import { SECONDS_PER_DAY, civilFromDays, daysFromCivil } from "./civil.ts";
import { footerTransitions, parsePosixTz } from "./posix.ts";
import { canonicalZoneName, zoneData } from "../tz/table.ts";

/** How a wall-clock time that is nonexistent (gap) or ambiguous (overlap) in a zone becomes an instant. */
export type Disambiguation = "compatible" | "skip" | "reject";

/**
 * Classification of a local (wall-clock) time in a zone.
 * - ok: exactly one instant.
 * - overlap: two or more instants, earliest first (fall-back).
 * - gap: no instant (spring-forward). offsetBefore is the offset in effect before the gap and
 *   gapEnd the instant at which the clock jumped over this wall time.
 */
export type LocalInfo =
  | { class: "ok"; instants: [number]; offsets: [number] }
  | { class: "overlap"; instants: number[]; offsets: number[] }
  | { class: "gap"; instants: []; offsets: []; offsetBefore: number; offsetAfter: number; gapEnd: number };

/** 400 Gregorian years: the period of every POSIX TZ footer rule. */
const PERIOD = 146_097 * SECONDS_PER_DAY;

/**
 * A zone from the pinned tzdb, compiled once into sorted transition instants with the offset of each
 * segment. Segment i covers [transitions[i-1], transitions[i]) and has offset offsets[i]. Explicit
 * transitions come from the TZif data; footer transitions are materialised for 400 years past the
 * last explicit one, and later instants are reduced by whole 400-year periods (footer rules repeat).
 */
export class Zone {
  readonly name: string;
  readonly fixed: boolean;
  private readonly trans: Float64Array;
  private readonly offs: Int32Array;
  private readonly reduceFrom: number;
  private readonly maxOffset: number;

  constructor(name: string, transitions: readonly number[], offsets: readonly number[], footer: string) {
    const tz = parsePosixTz(footer);
    if (footer !== "" && !tz) throw new Error(`unsupported TZ footer ${footer} in ${name}`);
    const trans = [...transitions];
    const offs = [...offsets];
    let reduceFrom = Infinity;
    if (tz?.dst) {
      const last = trans.length ? (trans[trans.length - 1] as number) : daysFromCivil(1800, 1, 1) * SECONDS_PER_DAY;
      const lastYear = civilFromDays(Math.floor(last / SECONDS_PER_DAY)).year;
      const base = lastYear + 2;
      reduceFrom = daysFromCivil(base, 1, 1) * SECONDS_PER_DAY;
      if (!trans.length) offs[0] = tz.std;
      for (let year = lastYear - 1; year <= base + 401; year++) {
        for (const [at, offset] of footerTransitions(tz, year)) {
          if (trans.length && at <= (trans[trans.length - 1] as number)) continue;
          if (offset === offs[offs.length - 1]) continue;
          trans.push(at);
          offs.push(offset);
        }
      }
    } else if (tz && !trans.length) {
      offs[0] = tz.std;
    }
    this.name = name;
    this.trans = Float64Array.from(trans);
    this.offs = Int32Array.from(offs);
    this.reduceFrom = reduceFrom;
    this.fixed = trans.length === 0;
    let max = 0;
    for (const o of offs) max = Math.max(max, Math.abs(o));
    this.maxOffset = max + 1;
  }

  /** Number of whole 400-year periods to subtract so that x falls inside the materialised range. */
  private periods(x: number): number {
    return x < this.reduceFrom + PERIOD ? 0 : Math.ceil((x - this.reduceFrom - PERIOD + 1) / PERIOD);
  }

  /** Index of the segment containing instant t: the number of transitions at or before t. */
  private segment(t: number): number {
    const trans = this.trans;
    let lo = 0;
    let hi = trans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((trans[mid] as number) <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** UTC offset in seconds (east positive) at an instant (epoch seconds). */
  offsetAt(instant: number): number {
    const k = this.periods(instant);
    return this.offs[this.segment(instant - k * PERIOD)] as number;
  }

  /** Wall-clock seconds since 1970-01-01T00:00 for an instant. */
  toLocal(instant: number): number {
    return instant + this.offsetAt(instant);
  }

  /** Resolve a wall-clock time to an instant; NaN when the mode yields no instant (skip in a gap, reject in a gap or overlap). */
  instant(local: number, mode: Disambiguation = "compatible"): number {
    const k = this.periods(local);
    const shift = k * PERIOD;
    const l = local - shift;
    const trans = this.trans;
    const offs = this.offs;
    const n = trans.length;
    let i = this.segment(l - this.maxOffset);
    let found = NaN;
    let count = 0;
    let preGap = offs[i] as number;
    for (; i <= n; i++) {
      const start = i === 0 ? -Infinity : (trans[i - 1] as number);
      if (start > l + this.maxOffset) break;
      const o = offs[i] as number;
      const t = l - o;
      if (start + o <= l) preGap = o;
      if (t >= start && (i === n || t < (trans[i] as number))) {
        if (count === 0) found = t;
        count++;
      }
    }
    if (count === 1) return found + shift;
    if (count > 1) return mode === "reject" ? NaN : found + shift;
    return mode === "compatible" ? l - preGap + shift : NaN;
  }

  /** Full classification of a wall-clock time. */
  classify(local: number): LocalInfo {
    const k = this.periods(local);
    const shift = k * PERIOD;
    const l = local - shift;
    const trans = this.trans;
    const offs = this.offs;
    const n = trans.length;
    const instants: number[] = [];
    const offsets: number[] = [];
    let i = this.segment(l - this.maxOffset);
    let preGap = i;
    for (; i <= n; i++) {
      const start = i === 0 ? -Infinity : (trans[i - 1] as number);
      if (start > l + this.maxOffset) break;
      const o = offs[i] as number;
      const t = l - o;
      if (start + o <= l) preGap = i;
      if (t >= start && (i === n || t < (trans[i] as number))) {
        instants.push(t + shift);
        offsets.push(o);
      }
    }
    if (instants.length === 1) return { class: "ok", instants: [instants[0] as number], offsets: [offsets[0] as number] };
    if (instants.length > 1) return { class: "overlap", instants, offsets };
    return {
      class: "gap",
      instants: [],
      offsets: [],
      offsetBefore: offs[preGap] as number,
      offsetAfter: offs[preGap + 1] as number,
      gapEnd: (trans[preGap] as number) + shift,
    };
  }

  /** Offset changes (instant, offset before, offset after) with from < instant < to. */
  changes(from: number, to: number): [number, number, number][] {
    const out: [number, number, number][] = [];
    for (let t = from; ; ) {
      const k = this.periods(t);
      const shift = k * PERIOD;
      const i = this.segment(t - shift);
      if (i >= this.trans.length) break;
      const at = (this.trans[i] as number) + shift;
      if (at >= to) break;
      const before = this.offs[i] as number;
      const after = this.offs[i + 1] as number;
      if (before !== after && at > from) out.push([at, before, after]);
      t = at;
    }
    return out;
  }
}

const zones = new Map<string, Zone>();

/** The compiled zone for an IANA name or link, or undefined when the pinned tzdb has no such zone. */
export function getZone(name: string): Zone | undefined {
  const canonical = canonicalZoneName(name);
  if (canonical === undefined) return undefined;
  let zone = zones.get(canonical);
  if (!zone) {
    const data = zoneData(canonical);
    if (!data) return undefined;
    const offsets = [(data.types[0] as { offset: number }).offset, ...data.typeIndex.map((t) => (data.types[t] as { offset: number }).offset)];
    zone = new Zone(canonical, data.transitions, offsets, data.footer);
    zones.set(canonical, zone);
  }
  return zone;
}
