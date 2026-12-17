/**
 * Optional Brain binding (export path "@chiselkit/calendar/brain"). The kit itself never imports Brain;
 * only this module does. Hosts pass calendarBackend as Brain's backend, wrap the client with
 * calendarClient, and run domain reads through readCalendarAt.
 */
import { jsonBackend, type BackendAdapter, type Brain, type CallerContext, type Json, type Outcome, type Revision } from "@chiselkit/brain";
import { canonicalBytes } from "./canonical.ts";
import { applyEdits, transitionEdits } from "./edits.ts";
import { describe, trace, verifyIntegrity } from "./inspect.ts";
import { engineCheck } from "./engine.ts";
import { failure } from "./errors.ts";
import { calendarKit, engineGate, parseEdits, parseState } from "./kit.ts";
import { LIMITS } from "./limits.ts";
import { queryWindow, readCalendar } from "./read.ts";
import type { State } from "./schema.ts";
import { SECONDS_PER_DAY } from "./time/civil.ts";
import { canonicalZoneName } from "./tz/table.ts";

/**
 * jsonBackend(calendarKit) plus the transition Brain needs for revertTo (one restore edit from the
 * current state to the target). Brain hands every hook its own structuredClone of the session state and
 * keeps only the returned state, so the hooks run the kit on that value directly instead of through the
 * kit's defensive restore/checkpoint copies: the results are identical (the parity proof compares them
 * with the standalone kit), and a near-limit edit is about a fifth faster in workerd (proof/brain/measure.json).
 *
 * Engine gate: a live apply (Brain passes an options object) on a state stamped with another tzdb is refused
 * with EngineMismatch unless it starts with the migrate edit, exactly as the standalone kit refuses it.
 * Journal replay (Brain passes no options) is not gated, so a journal an older release wrote still replays
 * and the stale state is reached, then refused, instead of the artifact becoming unreadable.
 */
const json = jsonBackend(calendarKit);
export const calendarBackend: BackendAdapter = {
  ...json,
  apply(state, edits, inputs, options) {
    const parsed = parseEdits(edits);
    if (!parsed.ok) return parsed;
    if (options !== undefined) {
      const stale = engineGate(state as unknown as State, parsed.value);
      if (stale) return stale;
    }
    const r = applyEdits(state as unknown as State, parsed.value, inputs, options?.diffLimit);
    if (!r.ok) return r;
    const { state: next, changes, previous, counts, truncated } = r.value;
    return { ok: true, value: { state: next as unknown as Json, edits: changes as unknown as Json[], previous: previous as unknown as Json[], counts, ...(truncated ? { truncated } : {}) } };
  },
  describe: (state, budget) => engineGate(state as unknown as State) ?? describe(state as unknown as State, budget),
  trace: (state, query) => engineGate(state as unknown as State) ?? trace(state as unknown as State, query),
  verifyIntegrity: (state) => engineGate(state as unknown as State) ?? verifyIntegrity(state as unknown as State),
  transition(state: Json, target: Json): Json[] {
    return transitionEdits(state as unknown as State, target as unknown as State) as unknown as Json[];
  },
};

/**
 * Validate a state before Brain.create: schema, the calendar zone, and maxEvents / maxStateBytes. A state
 * stamped with an older tzdb is accepted as is (and then refused by reads and edits until migrated); one
 * from a newer engine is refused with EngineMismatch.
 */
export function checkInitialState(value: unknown): Outcome<State> {
  const parsed = parseState(value);
  if (!parsed.ok) return parsed;
  const state = parsed.value;
  const engine = engineCheck(state);
  if (engine?.details?.reason === "newer") return engine;
  if (canonicalZoneName(state.zone) === undefined) return failure("InvalidZone", `unknown zone ${state.zone}`, { zone: state.zone });
  const events = Object.keys(state.events).length;
  if (events > LIMITS.maxEvents) return failure("CalendarTooLarge", `the state holds ${events} events; the limit is ${LIMITS.maxEvents}`, { limit: "events", actual: events, max: LIMITS.maxEvents });
  const bytes = canonicalBytes(state);
  if (bytes > LIMITS.maxStateBytes) return failure("CalendarTooLarge", `the state is ${bytes} bytes; the limit is ${LIMITS.maxStateBytes}`, { limit: "bytes", actual: bytes, max: LIMITS.maxStateBytes });
  return { ok: true, value: state };
}

/** A Brain client whose create validates the initial calendar (Brain treats state as opaque JSON). */
export function calendarClient(brain: Brain): Brain {
  return {
    ...brain,
    async create(ctx, input) {
      const state = checkInitialState(input?.state);
      return state.ok ? brain.create(ctx, { state: calendarKit.checkpoint(state.value) as unknown as Json }) : state;
    },
  };
}

export type CalendarRead = Revision & { value: Json };

/**
 * The kit-owned read entrypoint: Brain read({ at }) → restore → the pure domain read (readCalendar).
 * query is a ReadQuery (expand | freeBusy | findSlots | exportIcs) plus an optional at tx. exportIcs pages by UID:
 * pass the returned tx as at and next as after to read the following page of the same revision. Its
 * DTSTAMP defaults to the clock of the transaction read (Brain lastEdited), so an export at a tx is
 * reproducible.
 */
export async function readCalendarAt(brain: Brain, ctx: CallerContext, query: { at?: string; [key: string]: Json | undefined }): Promise<Outcome<CalendarRead>> {
  const { at, ...q } = query ?? {};
  const read = await brain.read(ctx, at === undefined ? {} : { at });
  if (!read.ok) return read;
  const { tx, digest, engine } = read.value;
  let clockMs: number | undefined;
  if (q.read === "exportIcs" && q.clockMs === undefined) {
    const edited = await brain.lastEdited(ctx, { at: tx });
    if (!edited.ok) return edited;
    clockMs = edited.value.clockMs;
  }
  const state = calendarKit.restore(read.value.state as unknown as State);
  const value = readCalendar(state, q, clockMs === undefined ? {} : { clockMs });
  return value.ok ? { ok: true, value: { tx, digest, engine, value: value.value } } : value;
}

/** Another calendar artifact whose busy time a freeBusy or findSlots read includes, read at its own optional tx. */
export type BusySource = { ctx: CallerContext; at?: string };
export type CalendarReadAcross = CalendarRead & { sources: { artifact: string; tx: string; digest: string }[] };
/** How readCalendarAcross reads one source's freeBusy: by default readCalendarAt on the same Brain; the hosted Worker asks the source's own Durable Object instead. */
export type SourceBusy = (source: BusySource, query: { [key: string]: Json }) => Promise<Outcome<CalendarRead>>;

/**
 * readCalendarAt for freeBusy and findSlots with busy time from other calendar artifacts (one schedule
 * per artifact, so a team's calendars may live in several). Each source is read at its own tx with a
 * freeBusy for the query's participants and resources over the query window (a day wider each side for
 * findSlots buffers, in the query's evaluation zone), and its intervals join the query as read-only
 * external busy time. Availability comes from this artifact only. A source refusal (permission, Deleted,
 * EngineMismatch, QueryTooLarge) is returned as is, with details.source naming it. At most
 * LIMITS.maxBusySources sources, and the gathered intervals stop at LIMITS.maxExternalIntervals.
 */
export async function readCalendarAcross(brain: Brain, ctx: CallerContext, query: { at?: string; [key: string]: Json | undefined }, sources: BusySource[], sourceBusy?: SourceBusy): Promise<Outcome<CalendarReadAcross>> {
  const { at, ...q } = query ?? {};
  if (q.read !== "freeBusy" && q.read !== "findSlots") return failure("InvalidQuery", "readCalendarAcross answers freeBusy and findSlots");
  if (sources.length > LIMITS.maxBusySources) return failure("QueryTooLarge", `${q.read} reads ${sources.length} other calendars`, { read: q.read, limit: "sources", actual: sources.length, max: LIMITS.maxBusySources });
  const read = await brain.read(ctx, at === undefined ? {} : { at });
  if (!read.ok) return read;
  const { tx, digest, engine } = read.value;
  const state = calendarKit.restore(read.value.state as unknown as State);
  const w = queryWindow(state, q);
  if (!w.ok) return w;
  const pad = q.read === "findSlots" ? SECONDS_PER_DAY : 0;
  const strings = (v: Json | undefined): string[] => (Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" ? [x] : x && typeof x === "object" && !Array.isArray(x) && Array.isArray(x.anyOf) ? x.anyOf.filter((y): y is string => typeof y === "string") : [])) : []);
  const who = [...new Set(q.read === "freeBusy" ? strings(q.who) : [...strings(q.required), ...strings(q.optional), ...strings(q.resources)])];
  const external: Json[] = Array.isArray(q.external) ? [...q.external] : [];
  const used: CalendarReadAcross["sources"] = [];
  const busyOf: SourceBusy = sourceBusy ?? ((src, fq) => readCalendarAt(brain, src.ctx, src.at === undefined ? fq : { ...fq, at: src.at }));
  for (const [i, src] of sources.entries()) {
    const fb = await busyOf(src, { read: "freeBusy", who, window: { from: w.value.from - pad, to: w.value.to + pad }, evalZone: w.value.zone });
    if (!fb.ok) return { ...fb, details: { ...fb.details, source: i } };
    for (const b of (fb.value.value as { busy: { who: string; intervals: { from: string; to: string; type: string }[] }[] }).busy)
      for (const iv of b.intervals) external.push({ who: b.who, from: iv.from, to: iv.to, type: iv.type });
    if (external.length > LIMITS.maxExternalIntervals) return failure("QueryTooLarge", `${q.read} gathers ${external.length} external intervals`, { read: q.read, limit: "external", actual: external.length, max: LIMITS.maxExternalIntervals, source: i });
    used.push({ artifact: src.ctx.artifact, tx: fb.value.tx, digest: fb.value.digest });
  }
  const value = readCalendar(state, { ...q, external });
  return value.ok ? { ok: true, value: { tx, digest, engine, value: value.value, sources: used } } : value;
}
