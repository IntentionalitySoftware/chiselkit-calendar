import { z } from "zod";
import { engineCheck } from "./engine.ts";
import { failure, type Outcome } from "./errors.ts";
import { computeBusy, instancesOf, typed, type ExternalBusy } from "./freebusy.ts";
import { BusinessTimeRead, businessTime, type BusinessQuery } from "./business.ts";
import { exportIcs } from "./ics/export.ts";
import { LIMITS } from "./limits.ts";
import { CalTime, Duration, Id, Weekday, ZoneName, type Event, type State } from "./schema.ts";
import { availabilityOf, findSlots } from "./slots.ts";
import { availableSpans, subtract } from "./spans.ts";
import { SECONDS_PER_DAY } from "./time/civil.ts";
import { formatTime, parseTime, toInstant } from "./time/value.ts";
import { getZone } from "./time/zone.ts";

const opt = <T extends z.ZodType>(schema: T) => schema.exactOptional();
const Bound = z.union([CalTime, z.number().int()]);
/** A UTC window [from, to): CalTime text (floating and DATE in the evaluation zone) or epoch seconds. */
export const ReadWindow = z.object({ from: Bound, to: Bound }).strict();
const Who = z.string().min(1).max(LIMITS.maxIdLength);
/** Array bound for the schema only; the published limits are checked afterwards and refused with QueryTooLarge. */
const SANITY = 100_000;
const Hhmm = z.string().regex(/^([01]\d|2[0-3])[0-5]\d$|^2400$/, "expected HHMM (0000-2400)");

/** A read-only busy interval from outside this artifact (another artifact's freeBusy, an external calendar). */
export const ExternalInterval = z.object({ who: Who, from: Bound, to: Bound, type: opt(z.enum(["BUSY", "BUSY-TENTATIVE"])) }).strict();

export const FreeBusyQuery = z
  .object({
    read: z.literal("freeBusy"),
    who: z.array(Who).min(1).max(SANITY),
    window: ReadWindow,
    evalZone: opt(ZoneName),
    external: opt(z.array(ExternalInterval).max(SANITY)),
  })
  .strict();

export const PreferredRange = z.union([
  z.object({ days: opt(z.array(Weekday).min(1).max(7)), from: Hhmm, to: Hhmm, zone: opt(ZoneName) }).strict(),
  z.object({ window: ReadWindow }).strict(),
]);

export const FindSlotsQuery = z
  .object({
    read: z.literal("findSlots"),
    window: ReadWindow,
    duration: Duration,
    required: opt(z.array(Who).max(SANITY)),
    optional: opt(z.array(Who).max(SANITY)),
    resources: opt(z.array(z.union([Id, z.object({ anyOf: z.array(Id).min(1).max(SANITY) }).strict()])).max(SANITY)),
    bufferBefore: opt(Duration),
    bufferAfter: opt(Duration),
    step: opt(Duration),
    earliest: opt(Hhmm),
    latest: opt(Hhmm),
    preferred: opt(z.array(PreferredRange).max(64)),
    maxResults: opt(z.number().int().min(1)),
    tentative: opt(z.enum(["busy", "free"])),
    evalZone: opt(ZoneName),
    external: opt(z.array(ExternalInterval).max(SANITY)),
  })
  .strict();

/** Domain reads (the kit-owned read entrypoint; src/brain.ts runs them on Brain read({at})). */
export const ReadQuery = z.discriminatedUnion("read", [
  z
    .object({
      read: z.literal("expand"),
      window: ReadWindow,
      cals: opt(z.array(Id).min(1).max(256)),
      uids: opt(z.array(z.string().min(1).max(LIMITS.maxIdLength)).min(1).max(LIMITS.maxEvents)),
      maxInstances: opt(z.number().int().min(1).max(LIMITS.maxInstancesPerQuery)),
      evalZone: opt(ZoneName),
    })
    .strict(),
  FreeBusyQuery,
  FindSlotsQuery,
  BusinessTimeRead,
  z
    .object({
      read: z.literal("exportIcs"),
      cal: opt(Id),
      after: opt(z.string().min(1).max(LIMITS.maxIdLength)),
      maxBytes: opt(z.number().int().min(4096).max(LIMITS.maxIcsBytes)),
      clockMs: opt(z.number().int()),
    })
    .strict(),
]);
export type ReadQuery = z.infer<typeof ReadQuery>;

type J = null | boolean | number | string | J[] | { [k: string]: J };
const utc = (s: number) => formatTime({ kind: "utc", instant: s });

function bound(v: string | number, zone: string): Outcome<number> {
  if (typeof v === "number") return { ok: true, value: v };
  const t = parseTime(v);
  return t.ok ? toInstant(t.value, { zone }) : t;
}

function resolve(w: { from: string | number; to: string | number }, zone: string): Outcome<{ from: number; to: number }> {
  const from = bound(w.from, zone);
  if (!from.ok) return from;
  const to = bound(w.to, zone);
  if (!to.ok) return to;
  if (to.value <= from.value) return failure("InvalidQuery", "the window must end after it starts", { window: w });
  return { ok: true, value: { from: from.value, to: to.value } };
}

/** The evaluation zone of a query: its evalZone, else the calendar zone. Floating and all-day values are placed in it (T1/T3). */
function evalZoneOf(state: State, q: { evalZone?: string }): Outcome<string> {
  const name = q.evalZone ?? state.zone;
  const z = getZone(name);
  return z ? { ok: true, value: z.name } : failure("InvalidZone", `unknown zone ${name}`, { zone: name });
}

function externals(list: z.infer<typeof ExternalInterval>[] | undefined, zone: string, read: string): Outcome<ExternalBusy[]> {
  if (!list) return { ok: true, value: [] };
  if (list.length > LIMITS.maxExternalIntervals) return failure("QueryTooLarge", `${read} carries ${list.length} external intervals`, { read, limit: "external", actual: list.length, max: LIMITS.maxExternalIntervals });
  const out: ExternalBusy[] = [];
  for (const [i, x] of list.entries()) {
    const w = resolve(x, zone);
    if (!w.ok) return { ...w, details: { ...w.details, external: i } };
    out.push({ who: x.who, from: w.value.from, to: w.value.to, type: x.type ?? "BUSY" });
  }
  return { ok: true, value: out };
}

/** The UTC window [from, to) a read query covers (findSlots without its buffers), for hosts that assemble external busy time. */
export function queryWindow(state: State, query: unknown): Outcome<{ from: number; to: number; zone: string }> {
  const stale = engineCheck(state);
  if (stale) return stale;
  const parsed = ReadQuery.safeParse(query);
  if (!parsed.success) return invalidQuery(parsed.error);
  const q = parsed.data;
  if (q.read === "exportIcs" || q.read === "businessTime") return failure("InvalidQuery", q.read + " has no window");
  const zone = evalZoneOf(state, q);
  if (!zone.ok) return zone;
  const w = resolve(q.window, zone.value);
  return w.ok ? { ok: true, value: { ...w.value, zone: zone.value } } : w;
}

function invalidQuery(error: z.ZodError): Outcome<never> {
  return failure("InvalidQuery", "the query does not match the calendar read schema", { issues: error.issues.slice(0, 8).map((i) => ({ path: i.path.map(String).join("."), message: i.message })) });
}

/**
 * Pure domain reads on a state.
 * - expand: instances in the window (M2 order and provenance).
 * - freeBusy: for each calendar address or resource id, its busy intervals in the window typed BUSY or
 *   BUSY-TENTATIVE, plus the time its availability leaves unavailable; external intervals are merged in.
 * - findSlots: ranked meeting times for required and optional participants and resources (src/slots.ts).
 * - exportIcs: one page of iCalendar text (M3), with DTSTAMP from clockMs.
 * - businessTime: business-day and working-time arithmetic (src/business.ts); owner and holidayCals read
 *   this state's availability and calendars.
 * A state this engine may not evaluate (another tzdb or state format) is refused with EngineMismatch.
 */
export function readCalendar(state: State, query: unknown, inputs: { clockMs?: number } = {}): Outcome<J> {
  const stale = engineCheck(state);
  if (stale) return stale;
  const parsed = ReadQuery.safeParse(query);
  if (!parsed.success) return invalidQuery(parsed.error);
  const q = parsed.data;
  if (q.read === "businessTime") {
    const { read: _read, ...bq } = q;
    return businessTime(bq as BusinessQuery, state);
  }
  if (q.read === "exportIcs") {
    const clockMs = q.clockMs ?? inputs.clockMs;
    if (clockMs === undefined) return failure("InvalidQuery", "exportIcs needs clockMs for DTSTAMP");
    const r = exportIcs(state, { clockMs, ...(q.cal !== undefined ? { cal: q.cal } : {}), ...(q.after !== undefined ? { after: q.after } : {}), ...(q.maxBytes !== undefined ? { maxBytes: q.maxBytes } : {}) });
    return r.ok ? { ok: true, value: r.value } : r;
  }
  const zone = evalZoneOf(state, q);
  if (!zone.ok) return zone;
  const w = resolve(q.window, zone.value);
  if (!w.ok) return w;
  const { from, to } = w.value;
  if (q.read === "expand") {
    const cals = q.cals ? new Set(q.cals) : null;
    const uids = q.uids ? new Set(q.uids) : null;
    const events: Record<string, Event> = {};
    for (const [uid, e] of Object.entries(state.events)) if ((!cals || cals.has(e.cal)) && (!uids || uids.has(uid))) events[uid] = e;
    const r = instancesOf(events, from, to, zone.value, q.maxInstances);
    if (!r.ok) return r;
    return { ok: true, value: { window: { from: utc(from), to: utc(to) }, count: r.value.length, instances: r.value as unknown as J[] } };
  }
  const ext = externals(q.external, zone.value, q.read);
  if (!ext.ok) return ext;
  if (q.read === "findSlots") {
    const preferred = [];
    for (const p of q.preferred ?? []) {
      if ("window" in p) {
        const pw = resolve(p.window, zone.value);
        if (!pw.ok) return pw;
        preferred.push(pw.value);
      } else preferred.push({ weekly: p });
    }
    return findSlots(state, {
      from,
      to,
      zone: zone.value,
      duration: q.duration,
      required: q.required ?? [],
      optional: q.optional ?? [],
      resources: q.resources ?? [],
      preferred,
      external: ext.value,
      ...(q.bufferBefore !== undefined ? { bufferBefore: q.bufferBefore } : {}),
      ...(q.bufferAfter !== undefined ? { bufferAfter: q.bufferAfter } : {}),
      ...(q.step !== undefined ? { step: q.step } : {}),
      ...(q.earliest !== undefined ? { earliest: q.earliest } : {}),
      ...(q.latest !== undefined ? { latest: q.latest } : {}),
      ...(q.maxResults !== undefined ? { maxResults: q.maxResults } : {}),
      ...(q.tentative !== undefined ? { tentative: q.tentative } : {}),
    });
  }
  const who = [...new Set(q.who)];
  if (who.length > LIMITS.maxQueryParticipants) return failure("QueryTooLarge", `freeBusy asks for ${who.length} participants`, { read: "freeBusy", limit: "participants", actual: who.length, max: LIMITS.maxQueryParticipants });
  const days = (to - from) / SECONDS_PER_DAY;
  if (days > LIMITS.maxFreeBusyDays) return failure("QueryTooLarge", `the freeBusy window spans ${Math.ceil(days)} days`, { read: "freeBusy", limit: "window", actual: Math.ceil(days), max: LIMITS.maxFreeBusyDays });
  const busy = computeBusy(state, who, from, to, zone.value, ext.value);
  if (!busy.ok) return busy;
  const rows = [];
  let intervals = 0;
  for (const b of busy.value) {
    const a = availabilityOf(state, b.who);
    const av = availableSpans(a, a ? getZone(a.zone) : undefined, from, to);
    if (!av.ok) return av;
    const unavailable = subtract([[from, to]], av.value);
    intervals += b.busy.length + b.tentative.length + unavailable.length;
    rows.push({ b, unavailable });
  }
  if (intervals > LIMITS.maxFreeBusyIntervals) return failure("QueryTooLarge", `the freeBusy answer holds ${intervals} intervals`, { read: "freeBusy", limit: "intervals", actual: intervals, max: LIMITS.maxFreeBusyIntervals });
  const out: J[] = rows.map(({ b, unavailable }) => ({
    who: b.who,
    kind: b.resource ? "resource" : "participant",
    intervals: typed(b).map((i) => ({ from: utc(i.from), to: utc(i.to), type: i.type })),
    unavailable: unavailable.map(([f, t]) => ({ from: utc(f), to: utc(t) })),
  }));
  return { ok: true, value: { window: { from: utc(from), to: utc(to) }, zone: zone.value, busy: out } };
}
