import { failure, type Outcome } from "./errors.ts";
import type { Availability } from "./schema.ts";
import { SECONDS_PER_DAY, weekday } from "./time/civil.ts";
import { parseTime, toInstant } from "./time/value.ts";
import type { Zone } from "./time/zone.ts";

/** A half-open UTC interval [from, to) in epoch seconds. Span lists are sorted, disjoint and non-adjacent. */
export type Span = [number, number];

const DAY_INDEX: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/** Seconds after local midnight of an HHMM text ("2400" is the end of the day). */
export const hhmm = (s: string): number => Number(s.slice(0, 2)) * 3600 + Number(s.slice(2, 4)) * 60;

/** Sort and merge overlapping or touching spans; empty spans are dropped. */
export function merge(spans: Span[]): Span[] {
  const s = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: Span[] = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

export function intersect(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i] as Span;
    const y = b[j] as Span;
    const lo = Math.max(x[0], y[0]);
    const hi = Math.min(x[1], y[1]);
    if (hi > lo) out.push([lo, hi]);
    if (x[1] < y[1]) i++;
    else j++;
  }
  return out;
}

/** a minus b. */
export function subtract(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  let j = 0;
  for (const [a0, a1] of a) {
    let cur = a0;
    while (j < b.length && (b[j] as Span)[1] <= cur) j++;
    let k = j;
    while (k < b.length && (b[k] as Span)[0] < a1) {
      const [b0, b1] = b[k] as Span;
      if (b0 > cur) out.push([cur, b0]);
      cur = Math.max(cur, b1);
      k++;
    }
    if (cur < a1) out.push([cur, a1]);
  }
  return out;
}

/** Index of the first span whose end is after t (binary search). */
function firstEndingAfter(spans: Span[], t: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if ((spans[m] as Span)[1] > t) hi = m;
    else lo = m + 1;
  }
  return lo;
}

/** Whether [from, to) overlaps any span. */
export function overlapsAny(spans: Span[], from: number, to: number): boolean {
  const s = spans[firstEndingAfter(spans, from)];
  return s !== undefined && s[0] < to;
}

/** Whether [from, to) lies inside one span (spans are merged, so inside the union). */
export function covered(spans: Span[], from: number, to: number): boolean {
  const s = spans[firstEndingAfter(spans, from)];
  return s !== undefined && s[0] <= from && s[1] >= to;
}

/** Offset segments [start, end, offset) of a zone covering [from, to). */
export function segments(z: Zone, from: number, to: number): [number, number, number][] {
  const out: [number, number, number][] = [];
  let start = from;
  for (const [at] of z.changes(from, to)) {
    out.push([start, at, z.offsetAt(start)]);
    start = at;
  }
  out.push([start, to, z.offsetAt(start)]);
  return out;
}

/**
 * Wall-clock ranges (local seconds) as UTC spans: every instant in [from, to) whose local time in the zone
 * lies in one of the ranges. A skipped (spring-forward) hour contributes nothing and a repeated (fall-back)
 * hour contributes both occurrences (deviation AV1).
 */
export function wallSpans(z: Zone, walls: Span[], from: number, to: number): Span[] {
  const segs = segments(z, from, to);
  const out: Span[] = [];
  for (const [w0, w1] of walls)
    for (const [s0, s1, off] of segs) {
      const a = Math.max(s0, w0 - off);
      const b = Math.min(s1, w1 - off);
      if (b > a) out.push([a, b]);
    }
  return merge(out);
}

/** Local days (days since 1970-01-01 in the zone) that can hold an instant of [from, to). */
function localDays(from: number, to: number): [number, number] {
  return [Math.floor(from / SECONDS_PER_DAY) - 2, Math.floor(to / SECONDS_PER_DAY) + 2];
}

export type WeeklyRange = { days?: readonly string[]; from: string; to: string };

/** Weekly wall-clock ranges (HHMM, optional weekdays; all days when absent) in a zone, as UTC spans within [from, to). */
export function weeklySpans(z: Zone, ranges: readonly WeeklyRange[], from: number, to: number): Span[] {
  const [d0, d1] = localDays(from, to);
  const walls: Span[] = [];
  for (let d = d0; d <= d1; d++) {
    const wd = weekday(d);
    for (const r of ranges) {
      if (r.days && !r.days.some((x) => DAY_INDEX[x] === wd)) continue;
      const a = hhmm(r.from);
      const b = hhmm(r.to);
      if (b > a) walls.push([d * SECONDS_PER_DAY + a, d * SECONDS_PER_DAY + b]);
    }
  }
  return wallSpans(z, merge(walls), from, to);
}

/**
 * When an owner is available within [from, to): the weekly windows inside the availability range
 * [start, end) and all time outside it (RFC 7953: a VAVAILABILITY does not constrain time it does not
 * cover). No availability means always available. start/end that are floating or DATE are placed in the
 * availability's own zone.
 */
export function availableSpans(a: Availability | undefined, z: Zone | undefined, from: number, to: number): Outcome<Span[]> {
  if (!a) return { ok: true, value: [[from, to]] };
  if (!z) return failure("InvalidZone", `unknown zone ${a.zone}`, { zone: a.zone });
  let lo = -Infinity;
  let hi = Infinity;
  for (const [which, text] of [["start", a.start], ["end", a.end]] as const) {
    if (text === undefined) continue;
    const v = parseTime(text);
    if (!v.ok) return v;
    const t = toInstant(v.value, { zone: z.name });
    if (!t.ok) return t;
    if (which === "start") lo = t.value;
    else hi = t.value;
  }
  const range: Span[] = hi > lo ? [[Math.max(from, lo), Math.min(to, hi)]] : [];
  const inRange = merge(range);
  const windows = inRange.length ? intersect(weeklySpans(z, a.windows, from, to), inRange) : [];
  return { ok: true, value: merge([...windows, ...subtract([[from, to]], inRange)]) };
}

/**
 * The step grid: instants in [from, to) whose local time in the zone is a whole number of steps after
 * local midnight. A repeated wall time yields both instants; a skipped one yields none.
 */
export function gridInstants(z: Zone, step: number, from: number, to: number): number[] {
  const segs = segments(z, from, to);
  const [d0, d1] = localDays(from, to);
  const out: number[] = [];
  for (let d = d0; d <= d1; d++)
    for (let k = 0; k * step < SECONDS_PER_DAY; k++) {
      const w = d * SECONDS_PER_DAY + k * step;
      for (const [s0, s1, off] of segs) {
        const t = w - off;
        if (t >= s0 && t < s1) out.push(t);
      }
    }
  out.sort((a, b) => a - b);
  return out;
}
