import { failure, type Outcome } from "../errors.ts";
import { SECONDS_PER_DAY, civilFromDays, civilFromSeconds, daysFromCivil, isValidCivil, localSeconds, type CivilDateTime } from "./civil.ts";
import { formatDuration, nominalDays, exactSeconds, type DurationValue } from "./duration.ts";
import { getZone, type Disambiguation, type Zone } from "./zone.ts";

/** RFC 5545 DATE: an all-day value, days since 1970-01-01. */
export type DateValue = { kind: "date"; day: number };
/** Floating DATE-TIME: wall-clock seconds since 1970-01-01T00:00, resolved in an evaluation zone. */
export type FloatingValue = { kind: "floating"; local: number };
/** UTC DATE-TIME: epoch seconds. */
export type UtcValue = { kind: "utc"; instant: number };
/** DATE-TIME with a zone: wall-clock seconds in a canonical tzdb zone. */
export type ZonedValue = { kind: "zoned"; local: number; zone: string };
export type TimeValue = DateValue | FloatingValue | UtcValue | ZonedValue;

/** Evaluation context: the zone in which floating and DATE values are placed on the timeline. */
export type EvalContext = { zone?: string };

export type Resolution =
  | { kind: "instant"; instant: number; offset: number; class: "ok" | "gap" | "overlap" }
  | { kind: "nonexistent"; offsetBefore: number; offsetAfter: number; gapEnd: number };

const TIME = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(?:(Z)|@([A-Za-z0-9_+\-]+(?:\/[A-Za-z0-9_+\-]+)*))?)?$/;

export function zone(name: string): Outcome<Zone> {
  const z = getZone(name);
  return z ? { ok: true, value: z } : failure("InvalidZone", `unknown time zone ${name}`, { zone: name });
}

function evalZone(ctx: EvalContext): Outcome<Zone> {
  return ctx.zone === undefined ? failure("InvalidZone", "a floating or DATE value needs an evaluation zone") : zone(ctx.zone);
}

/** Parse the compact state form: YYYYMMDD, YYYYMMDDTHHMMSS, ...Z or ...@Area/Location. Links resolve to canonical zones. */
export function parseTime(text: string): Outcome<TimeValue> {
  const m = TIME.exec(text);
  if (!m) return failure("InvalidTime", `expected YYYYMMDD[THHMMSS[Z|@Zone]], got ${text}`, { value: text });
  const [, y, mo, d, h, mi, s, utc, zoneName] = m;
  const civil = { year: Number(y), month: Number(mo), day: Number(d), hour: Number(h ?? 0), minute: Number(mi ?? 0), second: Number(s ?? 0) };
  if (!isValidCivil(civil)) return failure("InvalidTime", `${text} is not a valid date or time`, { value: text });
  if (h === undefined) return { ok: true, value: { kind: "date", day: daysFromCivil(civil.year, civil.month, civil.day) } };
  const local = localSeconds(civil);
  if (utc) return { ok: true, value: { kind: "utc", instant: local } };
  if (zoneName === undefined) return { ok: true, value: { kind: "floating", local } };
  const z = zone(zoneName);
  return z.ok ? { ok: true, value: { kind: "zoned", local, zone: z.value.name } } : z;
}

const pad = (n: number, w: number) => String(n).padStart(w, "0");

function formatLocal(local: number): string {
  const c = civilFromSeconds(local);
  return `${pad(c.year, 4)}${pad(c.month, 2)}${pad(c.day, 2)}T${pad(c.hour, 2)}${pad(c.minute, 2)}${pad(c.second, 2)}`;
}

export function formatTime(v: TimeValue): string {
  switch (v.kind) {
    case "date": {
      const c = civilFromDays(v.day);
      return `${pad(c.year, 4)}${pad(c.month, 2)}${pad(c.day, 2)}`;
    }
    case "floating":
      return formatLocal(v.local);
    case "utc":
      return formatLocal(v.instant) + "Z";
    case "zoned":
      return `${formatLocal(v.local)}@${v.zone}`;
  }
}

/** Local wall time to instant with explicit disambiguation (see Zone.classify for the rules). */
export function resolveLocal(zoneName: string, local: number | CivilDateTime, mode: Disambiguation): Outcome<Resolution> {
  const z = zone(zoneName);
  if (!z.ok) return z;
  const wall = typeof local === "number" ? local : localSeconds(local);
  const info = z.value.classify(wall);
  if (info.class === "ok") return { ok: true, value: { kind: "instant", instant: info.instants[0], offset: info.offsets[0], class: "ok" } };
  if (info.class === "overlap") {
    if (mode === "reject") {
      return failure("InvalidTime", `${formatLocal(wall)} is ambiguous in ${z.value.name}`, { reason: "ambiguous", zone: z.value.name, local: formatLocal(wall), instants: info.instants, offsets: info.offsets });
    }
    return { ok: true, value: { kind: "instant", instant: info.instants[0] as number, offset: info.offsets[0] as number, class: "overlap" } };
  }
  if (mode === "compatible") {
    return { ok: true, value: { kind: "instant", instant: wall - info.offsetBefore, offset: info.offsetBefore, class: "gap" } };
  }
  if (mode === "skip") return { ok: true, value: { kind: "nonexistent", offsetBefore: info.offsetBefore, offsetAfter: info.offsetAfter, gapEnd: info.gapEnd } };
  return failure("InvalidTime", `${formatLocal(wall)} does not exist in ${z.value.name}`, { reason: "nonexistent", zone: z.value.name, local: formatLocal(wall), offsetBefore: info.offsetBefore, offsetAfter: info.offsetAfter });
}

/** Instant to local wall time in a zone, with the offset in effect. */
export function instantToLocal(zoneName: string, instant: number): Outcome<{ local: number; offset: number; civil: CivilDateTime }> {
  const z = zone(zoneName);
  if (!z.ok) return z;
  const offset = z.value.offsetAt(instant);
  return { ok: true, value: { local: instant + offset, offset, civil: civilFromSeconds(instant + offset) } };
}

/** First instant of a local date in a zone: local midnight, or the end of the gap when midnight does not exist. */
export function startOfDay(z: Zone, day: number): number {
  const info = z.classify(day * SECONDS_PER_DAY);
  return info.class === "gap" ? info.gapEnd : (info.instants[0] as number);
}

/**
 * Instant of a value. Zoned and floating values use §3.3.5 (compatible): a nonexistent wall time takes
 * the offset before the gap, an ambiguous one its first occurrence. DATE values are the start of the
 * local day. Floating and DATE values are placed in ctx.zone.
 */
export function toInstant(v: TimeValue, ctx: EvalContext = {}): Outcome<number> {
  switch (v.kind) {
    case "utc":
      return { ok: true, value: v.instant };
    case "zoned": {
      const z = zone(v.zone);
      return z.ok ? { ok: true, value: z.value.instant(v.local, "compatible") } : z;
    }
    case "floating": {
      const z = evalZone(ctx);
      return z.ok ? { ok: true, value: z.value.instant(v.local, "compatible") } : z;
    }
    case "date": {
      const z = evalZone(ctx);
      return z.ok ? { ok: true, value: startOfDay(z.value, v.day) } : z;
    }
  }
}

/**
 * value + duration. Nominal days and weeks move the wall clock (so P1D keeps the time of day across
 * DST); hours, minutes and seconds are then added as exact elapsed time. DATE values accept only
 * whole days and weeks. A floating value is placed in ctx.zone when one is given, so exact time
 * across a DST change is elapsed time there; without a zone it is plain wall-clock arithmetic.
 *
 * A zoned or floating result is a wall time, as iCalendar writes it. When the exact result is the
 * second occurrence of a repeated (fall-back) wall time, that wall time reads back as the first
 * occurrence; use instantAfter when the instant itself is needed, as eventBounds does.
 */
export function addDuration(v: TimeValue, d: DurationValue, ctx: EvalContext = {}): Outcome<TimeValue> {
  const days = nominalDays(d);
  const exact = exactSeconds(d);
  switch (v.kind) {
    case "date":
      if (exact !== 0) return dateWithTime(d);
      return { ok: true, value: { kind: "date", day: v.day + days } };
    case "utc":
      return { ok: true, value: { kind: "utc", instant: v.instant + days * SECONDS_PER_DAY + exact } };
    case "zoned": {
      const z = zone(v.zone);
      if (!z.ok) return z;
      return { ok: true, value: { kind: "zoned", local: z.value.toLocal(shiftWall(z.value, v.local, days, exact)), zone: z.value.name } };
    }
    case "floating": {
      if (ctx.zone === undefined) return { ok: true, value: { kind: "floating", local: v.local + days * SECONDS_PER_DAY + exact } };
      const z = zone(ctx.zone);
      if (!z.ok) return z;
      return { ok: true, value: { kind: "floating", local: z.value.toLocal(shiftWall(z.value, v.local, days, exact)) } };
    }
  }
}

/** The exact instant of value + duration, with the same nominal/exact rules as addDuration. */
export function instantAfter(v: TimeValue, d: DurationValue, ctx: EvalContext = {}): Outcome<number> {
  const days = nominalDays(d);
  const exact = exactSeconds(d);
  switch (v.kind) {
    case "date": {
      if (exact !== 0) return dateWithTime(d);
      const z = evalZone(ctx);
      return z.ok ? { ok: true, value: startOfDay(z.value, v.day + days) } : z;
    }
    case "utc":
      return { ok: true, value: v.instant + days * SECONDS_PER_DAY + exact };
    case "zoned": {
      const z = zone(v.zone);
      return z.ok ? { ok: true, value: shiftWall(z.value, v.local, days, exact) } : z;
    }
    case "floating": {
      const z = evalZone(ctx);
      return z.ok ? { ok: true, value: shiftWall(z.value, v.local, days, exact) } : z;
    }
  }
}

function dateWithTime(d: DurationValue): Outcome<never> {
  return failure("InvalidTime", `a DATE value cannot take a duration with a time part (${formatDuration(d)})`, { duration: formatDuration(d) });
}

/** Instant of (wall + nominal days) resolved with §3.3.5, plus exact seconds. */
function shiftWall(z: Zone, local: number, days: number, exact: number): number {
  return z.instant(local + days * SECONDS_PER_DAY, "compatible") + exact;
}

/**
 * b - a. Two DATE values give whole nominal days (P{n}D). Anything else gives exact elapsed time as
 * a time-only duration (PT{h}H{m}M{s}S), since a day part would be nominal.
 */
export function difference(a: TimeValue, b: TimeValue, ctx: EvalContext = {}): Outcome<DurationValue> {
  if (a.kind === "date" && b.kind === "date") {
    const n = b.day - a.day;
    return { ok: true, value: { sign: n < 0 ? -1 : 1, weeks: 0, days: Math.abs(n), seconds: 0 } };
  }
  const ia = toInstant(a, ctx);
  if (!ia.ok) return ia;
  const ib = toInstant(b, ctx);
  if (!ib.ok) return ib;
  const n = ib.value - ia.value;
  return { ok: true, value: { sign: n < 0 ? -1 : 1, weeks: 0, days: 0, seconds: Math.abs(n) } };
}

const KIND_RANK = { date: 0, floating: 1, utc: 2, zoned: 3 } as const;

/**
 * Total order: by instant (floating and DATE values placed in ctx.zone, or read as UTC when no zone
 * is given), then DATE < floating < UTC < zoned, then by canonical text. Never fails: an unknown zone
 * on a zoned value sorts as UTC wall time.
 */
export function compare(a: TimeValue, b: TimeValue, ctx: EvalContext = {}): number {
  const ia = sortInstant(a, ctx);
  const ib = sortInstant(b, ctx);
  if (ia !== ib) return ia < ib ? -1 : 1;
  if (a.kind !== b.kind) return KIND_RANK[a.kind] - KIND_RANK[b.kind];
  const ta = formatTime(a);
  const tb = formatTime(b);
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

function sortInstant(v: TimeValue, ctx: EvalContext): number {
  const r = toInstant(v, ctx);
  if (r.ok) return r.value;
  switch (v.kind) {
    case "date":
      return v.day * SECONDS_PER_DAY;
    case "floating":
    case "zoned":
      return v.local;
    case "utc":
      return v.instant;
  }
}

/**
 * The effective end of an event (RFC 5545 §3.6.1, §3.8.2.2, §3.8.2.5):
 * - DTEND given: same value type as DTSTART (DATE with DATE; floating with floating; UTC and zoned
 *   may mix), and not before DTSTART.
 * - DURATION given: DTSTART + DURATION; for a DATE start it must be whole days or weeks; not negative.
 * - Neither: one day after a DATE start, or DTSTART itself for a DATE-TIME start.
 * Both DTEND and DURATION is an error.
 */
export function eventEnd(start: TimeValue, spec: { end?: TimeValue; duration?: DurationValue }, ctx: EvalContext = {}): Outcome<TimeValue> {
  if (spec.end && spec.duration) return failure("InvalidTime", "an event has either DTEND or DURATION, not both");
  if (spec.end) {
    const end = spec.end;
    const startDate = start.kind === "date";
    if (startDate !== (end.kind === "date") || (start.kind === "floating") !== (end.kind === "floating")) {
      return failure("InvalidTime", `DTEND ${formatTime(end)} must have the same value type as DTSTART ${formatTime(start)}`, { start: formatTime(start), end: formatTime(end) });
    }
    const diff = startDate ? (end as DateValue).day - (start as DateValue).day : instantDiff(start, end, ctx);
    if (typeof diff !== "number") return diff;
    if (diff < 0) return failure("InvalidTime", `DTEND ${formatTime(end)} is before DTSTART ${formatTime(start)}`, { start: formatTime(start), end: formatTime(end) });
    return { ok: true, value: end };
  }
  if (spec.duration) {
    if (spec.duration.sign < 0 && (spec.duration.weeks || spec.duration.days || spec.duration.seconds)) {
      return failure("InvalidTime", `an event DURATION cannot be negative (${formatDuration(spec.duration)})`, { duration: formatDuration(spec.duration) });
    }
    return addDuration(start, spec.duration, ctx);
  }
  if (start.kind === "date") return { ok: true, value: { kind: "date", day: start.day + 1 } };
  return { ok: true, value: start };
}

function instantDiff(a: TimeValue, b: TimeValue, ctx: EvalContext): number | Outcome<never> {
  if (a.kind === "floating" && b.kind === "floating" && ctx.zone === undefined) return b.local - a.local;
  const ia = toInstant(a, ctx);
  if (!ia.ok) return ia;
  const ib = toInstant(b, ctx);
  if (!ib.ok) return ib;
  return ib.value - ia.value;
}

/**
 * Busy interval [start, end) of an event on the timeline. An all-day event covers
 * [local midnight of DTSTART, local midnight of its end date) in ctx.zone, so a day can be 23 or 25
 * hours long, and a day whose midnight falls in a gap starts when the gap ends.
 */
export function eventBounds(start: TimeValue, spec: { end?: TimeValue; duration?: DurationValue }, ctx: EvalContext = {}): Outcome<{ start: number; end: number }> {
  const end = eventEnd(start, spec, ctx);
  if (!end.ok) return end;
  const s = toInstant(start, ctx);
  if (!s.ok) return s;
  const e = spec.duration ? instantAfter(start, spec.duration, ctx) : toInstant(end.value, ctx);
  if (!e.ok) return e;
  return { ok: true, value: { start: s.value, end: e.value } };
}
