/**
 * Optional Brain binding (export path "@chiselkit/calendar/brain"). The kit itself never imports Brain;
 * only this module does. Hosts pass calendarBackend as Brain's backend, wrap the client with
 * calendarClient, and run domain reads through readCalendarAt.
 */
import { jsonBackend, type BackendAdapter, type Brain, type CallerContext, type Json, type Outcome, type Revision } from "@chiselkit/brain";
import { canonicalBytes } from "./canonical.ts";
import { applyEdits, transitionEdits } from "./edits.ts";
import { describe, trace, verifyIntegrity } from "./inspect.ts";
import { failure } from "./errors.ts";
import { calendarKit, parseEdits, parseState } from "./kit.ts";
import { LIMITS } from "./limits.ts";
import { readCalendar } from "./read.ts";
import type { State } from "./schema.ts";
import { canonicalZoneName } from "./tz/table.ts";

/**
 * jsonBackend(calendarKit) plus the transition Brain needs for revertTo (one restore edit from the
 * current state to the target). Brain hands every hook its own structuredClone of the session state and
 * keeps only the returned state, so the hooks run the kit on that value directly instead of through the
 * kit's defensive restore/checkpoint copies: the results are identical (the parity proof compares them
 * with the standalone kit), and a near-limit edit is about a fifth faster in workerd (proof/brain/measure.json).
 */
const json = jsonBackend(calendarKit);
export const calendarBackend: BackendAdapter = {
  ...json,
  apply(state, edits, inputs, options) {
    const parsed = parseEdits(edits);
    if (!parsed.ok) return parsed;
    const r = applyEdits(state as unknown as State, parsed.value, inputs, options?.diffLimit);
    if (!r.ok) return r;
    const { state: next, changes, previous, counts, truncated } = r.value;
    return { ok: true, value: { state: next as unknown as Json, edits: changes as unknown as Json[], previous: previous as unknown as Json[], counts, ...(truncated ? { truncated } : {}) } };
  },
  describe: (state, budget) => describe(state as unknown as State, budget),
  trace: (state, query) => trace(state as unknown as State, query),
  verifyIntegrity: (state) => verifyIntegrity(state as unknown as State),
  transition(state: Json, target: Json): Json[] {
    return transitionEdits(state as unknown as State, target as unknown as State) as unknown as Json[];
  },
};

/** Validate a state before Brain.create: schema, the calendar zone, and maxEvents / maxStateBytes. */
export function checkInitialState(value: unknown): Outcome<State> {
  const parsed = parseState(value);
  if (!parsed.ok) return parsed;
  const state = parsed.value;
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
 * query is a ReadQuery (expand | freeBusy | exportIcs) plus an optional at tx. exportIcs pages by UID:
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
