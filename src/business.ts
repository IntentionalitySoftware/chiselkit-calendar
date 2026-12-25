import { z } from "zod";
import { utf8Length } from "./canonical.ts";
import { failure, type Outcome } from "./errors.ts";
import { instancesOf } from "./freebusy.ts";
import { parseIcs } from "./ics/import.ts";
import { LIMITS } from "./limits.ts";
import { Availability, CalTime, Duration, Id, Weekday, ZoneName, type Event, type Override, type State } from "./schema.ts";
import { availabilityOf } from "./slots.ts";
import { intersect, merge, subtract, weeklySpans, type Span, type WeeklyRange } from "./spans.ts";
import { SECONDS_PER_DAY } from "./time/civil.ts";
import { formatDuration, parseDuration } from "./time/duration.ts";
import { formatTime, parseTime, toInstant } from "./time/value.ts";
import { getZone, type Zone } from "./time/zone.ts";

type J = null | boolean | number | string | J[] | { [k: string]: J };
const opt = <T extends z.ZodType>(schema: T) => schema.exactOptional();
/** Array bound for the schema only; the published limits are checked afterwards and refused with QueryTooLarge. */
const SANITY = 100_000;
const DateText = z.string().regex(/^\d{8}$/, "expected a DATE, YYYYMMDD");
const Bound = z.union([CalTime, z.number().int()]);
const Holiday = z.union([DateText, z.object({ date: DateText, name: opt(z.string().min(1).max(LIMITS.maxTextLength)) }).strict()]);
const WEEK = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

/**
 * A business calendar: weekly wall-clock working windows in an IANA zone, a weekend mask, and closures.
 * - windows: the shape of Availability.windows. Absent: 09:00-17:00 on every day outside the weekend
 *   (Monday to Friday when weekend is absent too).
 * - weekend: weekdays that are never business days, whatever the windows say.
 * - holidays: DATEs (optionally named); each closes its whole local day.
 * - ics: holiday or closure calendars as .ics text; every instance that is not CANCELLED closes its span
 *   (an all-day event its local days, a timed event its hours), whatever its TRANSP. Recurrence is expanded.
 * - owner, holidayCals: only on a stored calendar (readCalendar): the owner's availability supplies zone and
 *   windows, and the events of the named calendars are closures like an overlay's.
 */
export const WorkCalendar = z
  .object({
    zone: opt(ZoneName),
    windows: opt(Availability.shape.windows),
    weekend: opt(z.array(Weekday).max(7)),
    holidays: opt(z.array(Holiday).max(SANITY)),
    ics: opt(z.array(z.string()).max(SANITY)),
    owner: opt(z.string().min(1).max(LIMITS.maxIdLength)),
    holidayCals: opt(z.array(Id).min(1).max(256)),
  })
  .strict();
export type WorkCalendar = z.infer<typeof WorkCalendar>;

const cal = { calendar: WorkCalendar };
const view = { viewZone: opt(ZoneName) };
const fields = {
  isBusinessDay: { ...cal, date: DateText },
  addBusinessDays: { ...cal, date: DateText, days: z.number().int() },
  businessDaysBetween: { ...cal, from: DateText, to: DateText, inclusive: opt(z.boolean()) },
  nextBusinessInstant: { ...cal, instant: Bound, ...view },
  previousBusinessInstant: { ...cal, instant: Bound, ...view },
  addWorkingTime: { ...cal, instant: Bound, duration: Duration, ...view },
  workingTimeBetween: { ...cal, from: Bound, to: Bound },
  workingSpans: { ...cal, window: z.object({ from: Bound, to: Bound }).strict(), ...view },
} as const;
export type BusinessOp = keyof typeof fields;
export const BUSINESS_OPS = Object.keys(fields) as BusinessOp[];

export const IsBusinessDayQuery = z.object(fields.isBusinessDay).strict();
export const AddBusinessDaysQuery = z.object(fields.addBusinessDays).strict();
export const BusinessDaysBetweenQuery = z.object(fields.businessDaysBetween).strict();
export const NextBusinessInstantQuery = z.object(fields.nextBusinessInstant).strict();
export const PreviousBusinessInstantQuery = z.object(fields.previousBusinessInstant).strict();
export const AddWorkingTimeQuery = z.object(fields.addWorkingTime).strict();
export const WorkingTimeBetweenQuery = z.object(fields.workingTimeBetween).strict();
export const WorkingSpansQuery = z.object(fields.workingSpans).strict();

const withOp = <K extends BusinessOp>(op: K) => z.object({ op: z.literal(op), ...fields[op] }).strict();
/** One business-time operation, discriminated by op (the payload of the businessTime read). */
export const BusinessQuery = z.discriminatedUnion("op", [
  withOp("isBusinessDay"),
  withOp("addBusinessDays"),
  withOp("businessDaysBetween"),
  withOp("nextBusinessInstant"),
  withOp("previousBusinessInstant"),
  withOp("addWorkingTime"),
  withOp("workingTimeBetween"),
  withOp("workingSpans"),
]);
export type BusinessQuery = z.infer<typeof BusinessQuery>;

const withRead = <K extends BusinessOp>(op: K) => z.object({ read: z.literal("businessTime"), op: z.literal(op), ...fields[op] }).strict();
/** The businessTime read on a stored calendar: a BusinessQuery plus read "businessTime" (ReadQuery). */
export const BusinessTimeRead = z.discriminatedUnion("op", [
  withRead("isBusinessDay"),
  withRead("addBusinessDays"),
  withRead("businessDaysBetween"),
  withRead("nextBusinessInstant"),
  withRead("previousBusinessInstant"),
  withRead("addWorkingTime"),
  withRead("workingTimeBetween"),
  withRead("workingSpans"),
]);

const DEFAULT_HOURS = { from: "0900", to: "1700" };
const CHUNK_DAYS = 366;

type Closure = { from: number; to: number; name?: string };
type Work = { z: Zone; windows: WeeklyRange[]; weekend: Set<number>; holidays: Map<number, string | undefined>; overlay: Record<string, Event> };

const invalid = (reason: string, message: string, details: Record<string, unknown> = {}) => failure("InvalidQuery", message, { reason, ...details });
const tooLarge = (op: string, limit: string, actual: number, max: number) => failure("QueryTooLarge", op + " " + limit + " " + actual + " is over the limit " + max, { read: "businessTime", op, limit, actual, max });
const searchExhausted = (op: string) => failure("QueryTooLarge", op + " found no answer within " + LIMITS.maxBusinessSearchDays + " days", { read: "businessTime", op, limit: "searchDays", max: LIMITS.maxBusinessSearchDays });

function dayOf(text: string): Outcome<number> {
  const v = parseTime(text);
  if (!v.ok) return v;
  return v.value.kind === "date" ? { ok: true, value: v.value.day } : failure("InvalidTime", "expected a DATE, got " + text, { value: text });
}

/** Resolve a work calendar into zone, windows, weekend, holiday days and overlay events (state: owner and holidayCals). */
function compile(op: string, c: WorkCalendar, state?: State): Outcome<Work> {
  if (!state && (c.owner !== undefined || c.holidayCals !== undefined)) return invalid("needsState", "owner and holidayCals need a stored calendar (the businessTime read)", { op });
  let zoneName = c.zone;
  let windows: WeeklyRange[] | undefined = c.windows;
  if (state && c.owner !== undefined) {
    const a = availabilityOf(state, c.owner);
    if (!a) return invalid("unknownOwner", "no availability is stored for " + c.owner, { owner: c.owner });
    zoneName ??= a.zone;
    windows ??= a.windows;
  }
  zoneName ??= state?.zone;
  if (zoneName === undefined) return invalid("zone", "the work calendar needs a zone", { op });
  const z = getZone(zoneName);
  if (!z) return failure("InvalidZone", "unknown time zone " + zoneName, { zone: zoneName });
  const weekend = new Set((c.weekend ?? (c.windows || c.owner !== undefined ? [] : ["SA", "SU"])).map((d) => WEEK.indexOf(d as never)));
  windows ??= [{ days: WEEK.filter((_, i) => !weekend.has(i)), ...DEFAULT_HOURS }];
  windows = windows.map((w) => ({ ...w, days: (w.days ?? WEEK).filter((d) => !weekend.has(WEEK.indexOf(d as never))) })).filter((w) => w.days.length && w.to > w.from);
  if (!windows.length) return invalid("noWorkingTime", "the work calendar has no working window outside the weekend", { op });
  const list = c.holidays ?? [];
  if (list.length > LIMITS.maxHolidays) return tooLarge(op, "holidays", list.length, LIMITS.maxHolidays);
  const holidays = new Map<number, string | undefined>();
  for (const h of list) {
    const d = dayOf(typeof h === "string" ? h : h.date);
    if (!d.ok) return d;
    const name = typeof h === "string" ? undefined : h.name;
    if (holidays.get(d.value) === undefined) holidays.set(d.value, name);
  }
  const overlays = c.ics ?? [];
  if (overlays.length > LIMITS.maxHolidayOverlays) return tooLarge(op, "overlays", overlays.length, LIMITS.maxHolidayOverlays);
  const bytes = overlays.reduce((n, t) => n + utf8Length(t), 0);
  if (bytes > LIMITS.maxIcsBytes) return failure("IcsTooLarge", "the holiday overlays are " + bytes + " bytes; the limit is " + LIMITS.maxIcsBytes, { limit: "icsBytes", actual: bytes, max: LIMITS.maxIcsBytes });
  const overlay: Record<string, Event> = {};
  for (const [i, text] of overlays.entries()) {
    const p = parseIcs(text, { zone: z.name });
    if (!p.ok) return { ...p, details: { ...p.details, overlay: i } };
    for (const [uid, ev] of Object.entries(p.value.events)) overlay["ics" + i + "/" + uid] = { cal: "overlay", ...ev } as Event;
  }
  for (const id of c.holidayCals ?? []) {
    if (!state?.cals[id]) return failure("UnknownCalendar", "no calendar " + id, { cal: id });
    for (const [uid, ev] of Object.entries(state.events)) if (ev.cal === id) overlay["cal/" + uid] = ev;
  }
  return { ok: true, value: { z, windows, weekend, holidays, overlay } };
}

/** The instant of local midnight starting a local day (a midnight in a gap starts when the clock resumes). */
const dayStart = (w: Work, day: number) => w.z.instant(day * SECONDS_PER_DAY, "compatible");
/** The local day holding an instant. */
const dayAt = (w: Work, t: number) => Math.floor(w.z.toLocal(t) / SECONDS_PER_DAY);

function closures(w: Work, from: number, to: number): Outcome<Closure[]> {
  const out: Closure[] = [];
  const d0 = dayAt(w, from);
  const d1 = dayAt(w, to - 1);
  for (const [d, name] of w.holidays) {
    if (d < d0 || d > d1) continue;
    const a = Math.max(from, dayStart(w, d));
    const b = Math.min(to, dayStart(w, d + 1));
    if (b > a) out.push(name === undefined ? { from: a, to: b } : { from: a, to: b, name });
  }
  if (Object.keys(w.overlay).length) {
    const inst = instancesOf(w.overlay, from, to, w.z.name);
    if (!inst.ok) return inst;
    for (const i of inst.value) {
      const e = w.overlay[i.uid] as Event;
      const src: Event | Override = i.source.kind === "override" ? ((e.ov as Record<string, Override>)[i.source.key] as Override) : e;
      if (src.status === "CANCELLED") continue;
      const a = Math.max(from, i.from);
      const b = Math.min(to, i.to);
      if (b > a) out.push(src.title === undefined ? { from: a, to: b } : { from: a, to: b, name: src.title });
    }
  }
  return { ok: true, value: out.sort((x, y) => x.from - y.from || x.to - y.to || (x.name ?? "").localeCompare(y.name ?? "")) };
}

type Piece = { open: Span[]; closed: Closure[]; work: Span[] };

/** Weekly windows, closures and the remaining working spans over [from, to). */
function piece(w: Work, from: number, to: number): Outcome<Piece> {
  const open = weeklySpans(w.z, w.windows, from, to);
  const c = closures(w, from, to);
  if (!c.ok) return c;
  return { ok: true, value: { open, closed: c.value, work: subtract(open, merge(c.value.map((x) => [x.from, x.to] as Span))) } };
}

function sumIn(spans: Span[], a: number, b: number): number {
  let s = 0;
  for (const [x, y] of intersect(spans, [[a, b]])) s += y - x;
  return s;
}

type DayInfo = { day: number; working: number; open: number; weekend: boolean; names: string[] };

/** Per local day of [d0, d1): working seconds, weekly-window seconds before closures, and closure names. */
function daysInfo(w: Work, d0: number, d1: number): Outcome<DayInfo[]> {
  const p = piece(w, dayStart(w, d0), dayStart(w, d1));
  if (!p.ok) return p;
  const out: DayInfo[] = [];
  let k = 0;
  const closed = p.value.closed;
  for (let d = d0; d < d1; d++) {
    const a = dayStart(w, d);
    const b = dayStart(w, d + 1);
    while (k < closed.length && (closed[k] as Closure).to <= a) k++;
    const names = new Set<string>();
    for (let j = k; j < closed.length && (closed[j] as Closure).from < b; j++) {
      const c = closed[j] as Closure;
      if (c.to > a && c.name !== undefined) names.add(c.name);
    }
    const wd = (((d + 4) % 7) + 7) % 7;
    out.push({ day: d, working: sumIn(p.value.work, a, b), open: sumIn(p.value.open, a, b), weekend: w.weekend.has(wd), names: [...names].sort() });
  }
  return { ok: true, value: out };
}

const reasonOf = (i: DayInfo) => (i.working > 0 ? "workday" : i.open > 0 ? "holiday" : i.weekend ? "weekend" : "nonWorkingDay");
const dateText = (day: number) => formatTime({ kind: "date", day });
const zoned = (z: Zone, t: number) => formatTime({ kind: "zoned", local: z.toLocal(t), zone: z.name });
const utc = (t: number) => formatTime({ kind: "utc", instant: t });

function pointer(w: Work, viewZone: string | undefined): Outcome<(t: number) => J> {
  if (viewZone === undefined) return { ok: true, value: (t) => ({ local: zoned(w.z, t), utc: utc(t) }) };
  const v = getZone(viewZone);
  if (!v) return failure("InvalidZone", "unknown time zone " + viewZone, { zone: viewZone });
  return { ok: true, value: (t) => ({ local: zoned(w.z, t), utc: utc(t), view: zoned(v, t) }) };
}

function toSeconds(w: Work, v: string | number): Outcome<number> {
  if (typeof v === "number") return { ok: true, value: v };
  const t = parseTime(v);
  return t.ok ? toInstant(t.value, { zone: w.z.name }) : t;
}

/** Working spans chunk by chunk from at, forward or backward, up to the search horizon. */
function* chunks(w: Work, at: number, forward: boolean): Generator<Outcome<Piece>> {
  const size = CHUNK_DAYS * SECONDS_PER_DAY;
  const horizon = LIMITS.maxBusinessSearchDays * SECONDS_PER_DAY;
  for (let done = 0; done < horizon; done += size) {
    const len = Math.min(size, horizon - done);
    yield forward ? piece(w, at + done, at + done + len) : piece(w, at - done - len, at - done);
  }
}

function exact(text: string): Outcome<number> {
  const d = parseDuration(text);
  if (!d) return invalid("duration", "duration is not a valid duration", { field: "duration", value: text });
  if (d.weeks || d.days) return invalid("nominalDuration", "a working duration is hours, minutes and seconds only; use addBusinessDays for days", { field: "duration", value: text });
  return { ok: true, value: d.sign * d.seconds };
}

/**
 * Evaluate one business-time operation (BusinessQuery). state is the stored calendar for owner and
 * holidayCals; without it those are refused (needsState). Conventions, all documented in
 * docs/business-days.md:
 * - isBusinessDay: a local day with working time left after closures (a half-day closure keeps it one).
 * - addBusinessDays: spreadsheet WORKDAY; the start date is never counted, days 0 returns it unchanged.
 * - businessDaysBetween: counts from, not to (numpy busday_count: [from, to), or (to, from] negated when to is
 *   before from); inclusive counts both ends (NETWORKDAYS, negated when reversed).
 * - nextBusinessInstant: instant inside working time, else the next span start. previousBusinessInstant:
 *   instant inside a span or at its end, else the previous span end.
 * - addWorkingTime: skips non-working time; a result on a span edge stays on it; 0 returns instant.
 * - workingTimeBetween: working seconds in [from, to), negative when to is before from.
 */
export function businessTime(query: BusinessQuery, state?: State): Outcome<J> {
  const q = query;
  const w = compile(q.op, q.calendar, state);
  if (!w.ok) return w;
  const work = w.value;
  switch (q.op) {
    case "isBusinessDay": {
      const d = dayOf(q.date);
      if (!d.ok) return d;
      const info = daysInfo(work, d.value, d.value + 1);
      if (!info.ok) return info;
      const i = info.value[0] as DayInfo;
      return { ok: true, value: { date: dateText(i.day), businessDay: i.working > 0, reason: reasonOf(i), holidays: i.names, workingSeconds: i.working } };
    }
    case "addBusinessDays": {
      const n = q.days;
      if (Math.abs(n) > LIMITS.maxBusinessDays) return tooLarge(q.op, "days", Math.abs(n), LIMITS.maxBusinessDays);
      const d = dayOf(q.date);
      if (!d.ok) return d;
      if (n === 0) return { ok: true, value: { date: dateText(d.value), holidaysSkipped: [] } };
      const step = n > 0 ? 1 : -1;
      const skipped: J[] = [];
      let left = Math.abs(n);
      for (let done = 0; done < LIMITS.maxBusinessSearchDays; done += CHUNK_DAYS) {
        const len = Math.min(CHUNK_DAYS, LIMITS.maxBusinessSearchDays - done);
        const lo = step > 0 ? d.value + 1 + done : d.value - done - len;
        const info = daysInfo(work, lo, lo + len);
        if (!info.ok) return info;
        const list = step > 0 ? info.value : info.value.reverse();
        for (const i of list) {
          if (i.working > 0) {
            if (--left === 0) return { ok: true, value: { date: dateText(i.day), holidaysSkipped: skipped } };
          } else if (i.open > 0) skipped.push({ date: dateText(i.day), names: i.names });
        }
      }
      return searchExhausted(q.op);
    }
    case "businessDaysBetween": {
      const a = dayOf(q.from);
      if (!a.ok) return a;
      const b = dayOf(q.to);
      if (!b.ok) return b;
      const extra = q.inclusive ? 1 : 0;
      const [lo, hi, sign] = a.value <= b.value ? [a.value, b.value + extra, 1] : [b.value + 1 - extra, a.value + 1, -1];
      if (hi - lo > LIMITS.maxBusinessSearchDays) return tooLarge(q.op, "window", hi - lo, LIMITS.maxBusinessSearchDays);
      let count = 0;
      for (let d = lo; d < hi; d += CHUNK_DAYS) {
        const info = daysInfo(work, d, Math.min(hi, d + CHUNK_DAYS));
        if (!info.ok) return info;
        for (const i of info.value) if (i.working > 0) count++;
      }
      return { ok: true, value: { days: sign * count } };
    }
    case "nextBusinessInstant":
    case "previousBusinessInstant": {
      const at = toSeconds(work, q.instant);
      if (!at.ok) return at;
      const point = pointer(work, q.viewZone);
      if (!point.ok) return point;
      const forward = q.op === "nextBusinessInstant";
      for (const p of chunks(work, forward ? at.value : at.value + 1, forward)) {
        if (!p.ok) return p;
        const spans = p.value.work;
        const s = forward ? spans[0] : spans[spans.length - 1];
        if (s) return { ok: true, value: point.value(forward ? Math.max(s[0], at.value) : Math.min(s[1], at.value)) };
      }
      return searchExhausted(q.op);
    }
    case "addWorkingTime": {
      const at = toSeconds(work, q.instant);
      if (!at.ok) return at;
      const s = exact(q.duration);
      if (!s.ok) return s;
      const point = pointer(work, q.viewZone);
      if (!point.ok) return point;
      if (s.value === 0) return { ok: true, value: point.value(at.value) };
      const forward = s.value > 0;
      let left = Math.abs(s.value);
      for (const p of chunks(work, at.value, forward)) {
        if (!p.ok) return p;
        const spans = forward ? p.value.work : [...p.value.work].reverse();
        for (const [a, b] of spans) {
          if (left <= b - a) return { ok: true, value: point.value(forward ? a + left : b - left) };
          left -= b - a;
        }
      }
      return searchExhausted(q.op);
    }
    case "workingTimeBetween": {
      const a = toSeconds(work, q.from);
      if (!a.ok) return a;
      const b = toSeconds(work, q.to);
      if (!b.ok) return b;
      const [lo, hi, sign] = a.value <= b.value ? [a.value, b.value, 1] : [b.value, a.value, -1];
      const days = Math.ceil((hi - lo) / SECONDS_PER_DAY);
      if (days > LIMITS.maxBusinessSearchDays) return tooLarge(q.op, "window", days, LIMITS.maxBusinessSearchDays);
      let total = 0;
      const size = CHUNK_DAYS * SECONDS_PER_DAY;
      for (let t = lo; t < hi; t += size) {
        const p = piece(work, t, Math.min(hi, t + size));
        if (!p.ok) return p;
        for (const [x, y] of p.value.work) total += y - x;
      }
      return { ok: true, value: { seconds: sign * total, duration: formatDuration({ sign: sign < 0 && total > 0 ? -1 : 1, weeks: 0, days: 0, seconds: total }) } };
    }
    case "workingSpans": {
      const a = toSeconds(work, q.window.from);
      if (!a.ok) return a;
      const b = toSeconds(work, q.window.to);
      if (!b.ok) return b;
      if (b.value <= a.value) return invalid("window", "the window must end after it starts", { window: q.window });
      const days = Math.ceil((b.value - a.value) / SECONDS_PER_DAY);
      if (days > LIMITS.maxWorkingSpansDays) return tooLarge(q.op, "window", days, LIMITS.maxWorkingSpansDays);
      const v = q.viewZone === undefined ? undefined : getZone(q.viewZone);
      if (q.viewZone !== undefined && !v) return failure("InvalidZone", "unknown time zone " + q.viewZone, { zone: q.viewZone });
      const p = piece(work, a.value, b.value);
      if (!p.ok) return p;
      let seconds = 0;
      for (const [x, y] of p.value.work) seconds += y - x;
      const span = (x: number, y: number): { [k: string]: J } => (v ? { from: zoned(work.z, x), to: zoned(work.z, y), viewFrom: zoned(v, x), viewTo: zoned(v, y) } : { from: zoned(work.z, x), to: zoned(work.z, y) });
      return {
        ok: true,
        value: {
          zone: work.z.name,
          spans: p.value.work.map(([x, y]) => span(x, y)),
          closures: p.value.closed.map((c) => (c.name === undefined ? span(c.from, c.to) : { ...span(c.from, c.to), name: c.name })),
          seconds,
        },
      };
    }
  }
}

function run<S extends z.ZodType>(op: BusinessOp, schema: S, query: unknown): Outcome<J> {
  const r = schema.safeParse(query);
  if (!r.success) return failure("InvalidQuery", "the query does not match the " + op + " schema", { issues: r.error.issues.slice(0, 8).map((i) => ({ path: i.path.map(String).join("."), message: i.message })) });
  return businessTime({ op, ...(r.data as object) } as BusinessQuery);
}

/** Stateless business-time functions: each validates an untrusted query against its schema (no op field). */
export const isBusinessDay = (query: unknown) => run("isBusinessDay", IsBusinessDayQuery, query);
export const addBusinessDays = (query: unknown) => run("addBusinessDays", AddBusinessDaysQuery, query);
export const businessDaysBetween = (query: unknown) => run("businessDaysBetween", BusinessDaysBetweenQuery, query);
export const nextBusinessInstant = (query: unknown) => run("nextBusinessInstant", NextBusinessInstantQuery, query);
export const previousBusinessInstant = (query: unknown) => run("previousBusinessInstant", PreviousBusinessInstantQuery, query);
export const addWorkingTime = (query: unknown) => run("addWorkingTime", AddWorkingTimeQuery, query);
export const workingTimeBetween = (query: unknown) => run("workingTimeBetween", WorkingTimeBetweenQuery, query);
export const workingSpans = (query: unknown) => run("workingSpans", WorkingSpansQuery, query);
