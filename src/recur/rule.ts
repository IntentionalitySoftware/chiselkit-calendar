import { failure, type Failure, type Outcome } from "../errors.ts";
import { SECONDS_PER_DAY, civilFromDays, daysFromCivil, isLeapYear, weekday } from "../time/civil.ts";
import { LIMITS } from "../limits.ts";
import type { Rrule } from "../schema.ts";

/**
 * RRULE (RFC 5545 §3.3.10) candidate generator over wall-clock seconds.
 *
 * The period and BYxxx semantics follow python-dateutil's rrule (the locked oracle) so the masks,
 * BYWEEKNO numbering, BYSETPOS positions and sub-daily stepping match it exactly, with two RFC fixes
 * recorded in docs/deviations.md: a BYDAY list mixing plain and ordinal days is a union (O2), and
 * BYSETPOS in a WEEKLY rule counts positions over the whole WKST week, including the first (O3).
 *
 * The generator knows nothing about zones, COUNT or UNTIL: it yields every wall time the rule
 * produces at or after DTSTART, in increasing order. The series layer resolves, skips (D1), counts
 * and bounds them.
 */

export const FREQS = ["YEARLY", "MONTHLY", "WEEKLY", "DAILY", "HOURLY", "MINUTELY", "SECONDLY"] as const;
const YEARLY = 0;
const MONTHLY = 1;
const WEEKLY = 2;
const DAILY = 3;
const HOURLY = 4;
const MINUTELY = 5;
const SECONDLY = 6;

export const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;

/** Thrown while iterating when a limit is hit; carries the typed failure. */
export class ExpansionError extends Error {
  readonly failure: Failure;
  constructor(f: Failure) {
    super(f.message);
    this.name = "ExpansionError";
    this.failure = f;
  }
}

/** Seconds of rule time the generator may search without finding a candidate (LIMITS.recurrenceSearchYears). */
const GUARD_SECONDS = Math.round(LIMITS.recurrenceSearchYears * 365.2425) * SECONDS_PER_DAY;
const MAX_WALL = daysFromCivil(10_000, 1, 1) * SECONDS_PER_DAY;

export type CompiledRule = {
  readonly freq: number;
  readonly interval: number;
  readonly wkst: number;
  readonly bymonth: Uint8Array | null;
  readonly byweekno: readonly number[] | null;
  readonly byyearday: ReadonlySet<number> | null;
  readonly bymonthday: Uint8Array | null;
  readonly bynmonthday: Uint8Array | null;
  readonly byweekday: Uint8Array | null;
  readonly bynweekday: readonly (readonly [number, number])[] | null;
  readonly byhour: Uint8Array | null;
  readonly byminute: Uint8Array | null;
  readonly bysecond: Uint8Array | null;
  readonly bysetpos: readonly number[] | null;
  /** freq < HOURLY: sorted seconds of day. */
  readonly timeset: readonly number[];
  /** freq >= HOURLY: sorted offsets inside one slot. */
  readonly slotTimes: readonly number[];
  readonly dtstart: number;
};

const mask = (values: readonly number[], size: number, offset = 0): Uint8Array => {
  const m = new Uint8Array(size);
  for (const v of values) m[v + offset] = 1;
  return m;
};
const pmod = (a: number, b: number) => ((a % b) + b) % b;
const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

function invalid(message: string, details?: Record<string, unknown>): Failure {
  return failure("InvalidRecurrence", message, details);
}

/** Compile a structured RRULE for a DTSTART given as wall-clock seconds. dateOnly forbids time parts (DATE series). */
export function compileRule(rule: Rrule, dtstart: number, dateOnly = false): Outcome<CompiledRule> {
  const freq = FREQS.indexOf(rule.freq);
  if (freq < 0) return invalid(`unknown FREQ ${rule.freq}`);
  if (dateOnly && (freq >= HOURLY || rule.byhour || rule.byminute || rule.bysecond)) {
    return invalid("an all-day (DATE) series cannot use a sub-daily FREQ or BYHOUR/BYMINUTE/BYSECOND", { freq: rule.freq });
  }
  if (rule.byweekno && freq !== YEARLY) return invalid("BYWEEKNO is only valid in a YEARLY rule", { freq: rule.freq });
  if (rule.bysecond?.includes(60)) return invalid("BYSECOND=60 (leap seconds) is not supported", { bysecond: rule.bysecond });
  const interval = rule.interval ?? 1;
  const wkst = rule.wkst ? WEEKDAYS.indexOf(rule.wkst) : 0;
  const days = Math.floor(dtstart / SECONDS_PER_DAY);
  const sod = dtstart - days * SECONDS_PER_DAY;
  const c = civilFromDays(days);
  const hour = Math.floor(sod / 3600);
  const minute = Math.floor((sod % 3600) / 60);
  const second = sod % 60;
  const dtWeekday = (weekday(days) + 6) % 7;

  let bymonth = rule.bymonth;
  let bymonthday = rule.bymonthday;
  let byday = rule.byday;
  if (!rule.byweekno && !rule.byyearday && !rule.bymonthday && !rule.byday) {
    if (freq === YEARLY) {
      bymonth ??= [c.month];
      bymonthday = [c.day];
    } else if (freq === MONTHLY) bymonthday = [c.day];
    else if (freq === WEEKLY) byday = [WEEKDAYS[dtWeekday] as string];
  }

  let byweekday: number[] | null = null;
  let bynweekday: [number, number][] | null = null;
  if (byday) {
    const plain = new Set<number>();
    const nth = new Map<string, [number, number]>();
    for (const d of byday) {
      const m = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/.exec(d);
      if (!m) return invalid(`bad BYDAY value ${d}`);
      const wd = WEEKDAYS.indexOf(m[2] as (typeof WEEKDAYS)[number]);
      const n = m[1] ? Number(m[1]) : 0;
      if (n === 0 || freq > MONTHLY) plain.add(wd);
      else nth.set(`${wd},${n}`, [wd, n]);
    }
    if (plain.size) byweekday = [...plain].sort((a, b) => a - b);
    if (nth.size) bynweekday = [...nth.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  }

  const byhour = rule.byhour ? [...new Set(rule.byhour)].sort((a, b) => a - b) : freq < HOURLY ? [hour] : null;
  const byminute = rule.byminute ? [...new Set(rule.byminute)].sort((a, b) => a - b) : freq < MINUTELY ? [minute] : null;
  const bysecond = rule.bysecond ? [...new Set(rule.bysecond)].sort((a, b) => a - b) : freq < SECONDLY ? [second] : null;

  // Sub-daily rules whose BYxxx can never be reached from DTSTART with this INTERVAL never match.
  if (freq >= HOURLY) {
    const unit = freq === HOURLY ? 3600 : freq === MINUTELY ? 60 : 1;
    const period = SECONDS_PER_DAY / unit;
    const g = gcd(interval % period || period, period);
    const start = Math.floor(sod / unit);
    let reachable = false;
    for (let r = start % g; r < period && !reachable; r += g) {
      const s = r * unit;
      const h = Math.floor(s / 3600);
      const mi = Math.floor((s % 3600) / 60);
      const se = s % 60;
      reachable = (!byhour || byhour.includes(h)) && (freq < MINUTELY || !byminute || byminute.includes(mi)) && (freq < SECONDLY || !bysecond || bysecond.includes(se));
    }
    if (!reachable) return invalid("the BYHOUR/BYMINUTE/BYSECOND values can never be reached from DTSTART with this INTERVAL", { freq: rule.freq, interval });
  }

  const timeset: number[] = [];
  const slotTimes: number[] = [];
  if (freq < HOURLY) {
    for (const h of byhour as number[]) for (const mi of byminute as number[]) for (const s of bysecond as number[]) timeset.push(h * 3600 + mi * 60 + s);
    timeset.sort((a, b) => a - b);
  } else if (freq === HOURLY) {
    for (const mi of byminute as number[]) for (const s of bysecond as number[]) slotTimes.push(mi * 60 + s);
    slotTimes.sort((a, b) => a - b);
  } else if (freq === MINUTELY) {
    for (const s of bysecond as number[]) slotTimes.push(s);
  } else slotTimes.push(0);

  return {
    ok: true,
    value: {
      freq,
      interval,
      wkst,
      bymonth: bymonth ? mask(bymonth, 13) : null,
      byweekno: rule.byweekno ? [...new Set(rule.byweekno)].sort((a, b) => a - b) : null,
      byyearday: rule.byyearday ? new Set(rule.byyearday) : null,
      bymonthday: bymonthday?.some((d) => d > 0) ? mask(bymonthday.filter((d) => d > 0), 32) : null,
      bynmonthday: bymonthday?.some((d) => d < 0) ? mask(bymonthday.filter((d) => d < 0), 32, 31) : null,
      byweekday: byweekday ? mask(byweekday, 7) : null,
      bynweekday,
      byhour: rule.byhour || freq < HOURLY ? mask(byhour as number[], 24) : null,
      byminute: rule.byminute || freq < MINUTELY ? mask(byminute as number[], 60) : null,
      bysecond: rule.bysecond || freq < SECONDLY ? mask(bysecond as number[], 61) : null,
      bysetpos: rule.bysetpos ? [...rule.bysetpos] : null,
      timeset,
      slotTimes,
      dtstart,
    },
  };
}

// Year masks (dateutil's M366MASK etc.): each is 7 days longer than the year for cross-year weeks.
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
function masks(leap: boolean) {
  const lengths = MONTH_LENGTHS.map((d, i) => (i === 1 && leap ? 29 : d));
  const yearlen = leap ? 366 : 365;
  const month = new Uint8Array(yearlen + 7);
  const mday = new Uint8Array(yearlen + 7);
  const nmday = new Int8Array(yearlen + 7);
  const range = [0];
  let i = 0;
  lengths.forEach((len, m) => {
    for (let d = 1; d <= len; d++, i++) {
      month[i] = m + 1;
      mday[i] = d;
      nmday[i] = d - len - 1;
    }
    range.push(i);
  });
  for (let d = 1; d <= 7; d++, i++) {
    month[i] = 1;
    mday[i] = d;
    nmday[i] = d - 32;
  }
  return { month, mday, nmday, range };
}
const MASKS = [masks(false), masks(true)] as const;

class YearInfo {
  year = NaN;
  month = NaN;
  yearlen = 0;
  nextyearlen = 0;
  yearStart = 0;
  yearweekday = 0;
  mmask: Uint8Array = MASKS[0].month;
  mdaymask: Uint8Array = MASKS[0].mday;
  nmdaymask: Int8Array = MASKS[0].nmday;
  mrange: number[] = MASKS[0].range;
  wnomask: Uint8Array | null = null;
  nwdaymask: Uint8Array | null = null;

  private readonly r: CompiledRule;

  constructor(r: CompiledRule) {
    this.r = r;
  }

  rebuild(year: number, month: number): void {
    const r = this.r;
    if (year !== this.year) {
      const leap = isLeapYear(year);
      this.yearlen = leap ? 366 : 365;
      this.nextyearlen = isLeapYear(year + 1) ? 366 : 365;
      this.yearStart = daysFromCivil(year, 1, 1);
      this.yearweekday = (weekday(this.yearStart) + 6) % 7;
      const m = MASKS[leap ? 1 : 0];
      this.mmask = m.month;
      this.mdaymask = m.mday;
      this.nmdaymask = m.nmday;
      this.mrange = m.range;
      this.wnomask = r.byweekno ? this.weekNumbers(year, r.byweekno) : null;
    }
    if (r.bynweekday && (month !== this.month || year !== this.year)) {
      const ranges: [number, number][] = [];
      if (r.freq === YEARLY) {
        if (r.bymonth) for (let mo = 1; mo <= 12; mo++) if (r.bymonth[mo]) ranges.push([this.mrange[mo - 1] as number, this.mrange[mo] as number]);
        if (!r.bymonth) ranges.push([0, this.yearlen]);
      } else if (r.freq === MONTHLY) ranges.push([this.mrange[month - 1] as number, this.mrange[month] as number]);
      const nw = new Uint8Array(this.yearlen);
      for (const [first, end] of ranges) {
        const last = end - 1;
        for (const [wd, n] of r.bynweekday) {
          let i: number;
          if (n < 0) {
            i = last + (n + 1) * 7;
            i -= pmod(this.wday(i) - wd, 7);
          } else {
            i = first + (n - 1) * 7;
            i += pmod(7 - this.wday(i) + wd, 7);
          }
          if (first <= i && i <= last) nw[i] = 1;
        }
      }
      this.nwdaymask = nw;
    }
    this.year = year;
    this.month = month;
  }

  wday(i: number): number {
    return (((this.yearweekday + i) % 7) + 7) % 7;
  }

  private weekNumbers(year: number, byweekno: readonly number[]): Uint8Array {
    const wkst = this.r.wkst;
    const yearlen = this.yearlen;
    const out = new Uint8Array(yearlen + 7);
    let no1wkst = pmod(7 - this.yearweekday + wkst, 7);
    const firstwkst = no1wkst;
    let wyearlen: number;
    if (no1wkst >= 4) {
      no1wkst = 0;
      wyearlen = yearlen + pmod(this.yearweekday - wkst, 7);
    } else wyearlen = yearlen - no1wkst;
    const numweeks = Math.floor(wyearlen / 7) + Math.floor((wyearlen % 7) / 4);
    const markWeek = (i: number) => {
      for (let j = 0; j < 7; j++) {
        out[i] = 1;
        i++;
        if (this.wday(i) === wkst) break;
      }
    };
    for (let n of byweekno) {
      if (n < 0) n += numweeks + 1;
      if (!(n > 0 && n <= numweeks)) continue;
      let i: number;
      if (n > 1) {
        i = no1wkst + (n - 1) * 7;
        if (no1wkst !== firstwkst) i -= 7 - firstwkst;
      } else i = no1wkst;
      markWeek(i);
    }
    if (byweekno.includes(1)) {
      let i = no1wkst + numweeks * 7;
      if (no1wkst !== firstwkst) i -= 7 - firstwkst;
      if (i < yearlen) markWeek(i);
    }
    if (no1wkst) {
      let lnumweeks: number;
      if (!byweekno.includes(-1)) {
        const lyearweekday = (weekday(daysFromCivil(year - 1, 1, 1)) + 6) % 7;
        let lno1wkst = pmod(7 - lyearweekday + wkst, 7);
        const lyearlen = isLeapYear(year - 1) ? 366 : 365;
        if (lno1wkst >= 4) {
          lno1wkst = 0;
          lnumweeks = 52 + Math.floor(((lyearlen + pmod(lyearweekday - wkst, 7)) % 7) / 4);
        } else lnumweeks = 52 + Math.floor(((yearlen - no1wkst) % 7) / 4);
      } else lnumweeks = -1;
      if (byweekno.includes(lnumweeks)) for (let i = 0; i < no1wkst; i++) out[i] = 1;
    }
    return out;
  }

  /** dateutil's day filter, with the BYDAY union fix (O2). */
  dayOk(i: number): boolean {
    const r = this.r;
    if (r.bymonth && !r.bymonth[this.mmask[i] as number]) return false;
    if (r.byweekno && !(this.wnomask as Uint8Array)[i]) return false;
    if (r.byweekday || r.bynweekday) {
      const plain = r.byweekday ? r.byweekday[this.wday(i)] === 1 : false;
      const nth = this.nwdaymask ? this.nwdaymask[i] === 1 : false;
      if (!plain && !nth) return false;
    }
    if (r.bymonthday || r.bynmonthday) {
      const p = r.bymonthday ? r.bymonthday[this.mdaymask[i] as number] === 1 : false;
      const n = r.bynmonthday ? r.bynmonthday[(this.nmdaymask[i] as number) + 31] === 1 : false;
      if (!p && !n) return false;
    }
    if (r.byyearday) {
      const s = r.byyearday;
      if (i < this.yearlen) {
        if (!s.has(i + 1) && !s.has(i - this.yearlen)) return false;
      } else if (!s.has(i + 1 - this.yearlen) && !s.has(i - this.yearlen - this.nextyearlen)) return false;
    }
    return true;
  }
}

/**
 * Lazy, allocation-light iterator over a compiled rule's candidates (wall seconds), ascending.
 * next() returns NaN when the rule runs past year 9999. It throws ExpansionError (InvalidRecurrence,
 * reason "noMatch") after LIMITS.recurrenceSearchYears of rule time without a candidate.
 */
export class RuleIterator {
  private readonly ii: YearInfo;
  private readonly r: CompiledRule;
  // Period state.
  private year = 0;
  private month = 0;
  private day = 0;
  private slot = 0;
  private done = false;
  // Current period output.
  private days: number[] = [];
  private times: readonly number[] = [];
  private base = 0;
  private di = 0;
  private ti = 0;
  private pos: number[] | null = null;
  private pi = 0;
  private lastFound: number;
  private readonly slot0: number;
  private readonly step: number;
  /** Units of work done (days or slots examined), for measurement. */
  work = 0;

  constructor(rule: CompiledRule) {
    this.r = rule;
    this.ii = new YearInfo(rule);
    const days = Math.floor(rule.dtstart / SECONDS_PER_DAY);
    const c = civilFromDays(days);
    this.year = c.year;
    this.month = c.month;
    this.day = days;
    const unit = rule.freq === HOURLY ? 3600 : rule.freq === MINUTELY ? 60 : 1;
    this.slot0 = Math.floor(rule.dtstart / unit) * unit;
    this.slot = this.slot0;
    this.step = rule.interval * unit;
    this.lastFound = rule.dtstart;
  }

  /** Move forward to the period that contains wall time t (no-op if already past it). Only valid without COUNT. */
  seek(t: number): void {
    const r = this.r;
    if (t <= r.dtstart) return;
    const tDay = Math.floor(t / SECONDS_PER_DAY);
    const tc = civilFromDays(tDay);
    const d0 = Math.floor(r.dtstart / SECONDS_PER_DAY);
    const c0 = civilFromDays(d0);
    let moved = false;
    switch (r.freq) {
      case YEARLY: {
        const k = Math.floor((tc.year - c0.year) / r.interval);
        if (k > 0 && c0.year + k * r.interval > this.year) {
          this.year = c0.year + k * r.interval;
          moved = true;
        }
        break;
      }
      case MONTHLY: {
        const m0 = c0.year * 12 + c0.month - 1;
        const k = Math.floor((tc.year * 12 + tc.month - 1 - m0) / r.interval);
        const m = m0 + k * r.interval;
        if (k > 0 && m > this.year * 12 + this.month - 1) {
          this.year = Math.floor(m / 12);
          this.month = (m % 12) + 1;
          moved = true;
        }
        break;
      }
      case WEEKLY: {
        const w0 = d0 - pmod((weekday(d0) + 6) % 7 - r.wkst, 7);
        const k = Math.floor((tDay - w0) / (7 * r.interval));
        const start = w0 + k * 7 * r.interval;
        if (k > 0 && start > this.day) {
          this.day = start;
          moved = true;
        }
        break;
      }
      case DAILY: {
        const k = Math.floor((tDay - d0) / r.interval);
        if (k > 0 && d0 + k * r.interval > this.day) {
          this.day = d0 + k * r.interval;
          moved = true;
        }
        break;
      }
      default: {
        const k = Math.floor((t - this.slot0) / this.step);
        if (k > 0 && this.slot0 + k * this.step > this.slot) {
          this.slot = this.slot0 + k * this.step;
          moved = true;
        }
      }
    }
    if (moved) {
      this.days = [];
      this.pos = null;
      this.di = 0;
      this.ti = 0;
      this.lastFound = Math.max(this.lastFound, t);
      if (r.freq === WEEKLY || r.freq === DAILY) {
        const c = civilFromDays(this.day);
        this.year = c.year;
        this.month = c.month;
      }
    }
  }

  next(): number {
    for (;;) {
      if (this.pos) {
        if (this.pi < this.pos.length) return this.found(this.pos[this.pi++] as number);
      } else if (this.di < this.days.length) {
        const v = (this.days[this.di] as number) * SECONDS_PER_DAY + this.base + (this.times[this.ti] as number);
        if (++this.ti >= this.times.length) {
          this.ti = 0;
          this.di++;
        }
        if (v >= this.r.dtstart) return this.found(v);
        continue;
      }
      if (this.done) return NaN;
      this.fill();
    }
  }

  private found(v: number): number {
    this.lastFound = v;
    return v;
  }

  private guard(periodStart: number): void {
    if (periodStart >= MAX_WALL) {
      this.done = true;
      return;
    }
    if (periodStart - this.lastFound > GUARD_SECONDS) {
      throw new ExpansionError(
        invalid(`the rule produced no instance in ${LIMITS.recurrenceSearchYears} years of searching`, { reason: "noMatch", searchYears: LIMITS.recurrenceSearchYears }),
      );
    }
  }

  /** Compute the current period's candidates, then advance the period state. */
  private fill(): void {
    const r = this.r;
    const ii = this.ii;
    this.days = [];
    this.pos = null;
    this.di = 0;
    this.ti = 0;
    this.pi = 0;
    if (r.freq >= HOURLY) {
      this.fillSlot();
      return;
    }
    const days = this.days;
    switch (r.freq) {
      case YEARLY: {
        this.guard(daysFromCivil(this.year, 1, 1) * SECONDS_PER_DAY);
        if (this.done) return;
        ii.rebuild(this.year, this.month);
        if (r.bymonth) {
          for (let mo = 1; mo <= 12; mo++) {
            if (!r.bymonth[mo]) continue;
            for (let i = ii.mrange[mo - 1] as number, end = ii.mrange[mo] as number; i < end; i++) if (ii.dayOk(i)) days.push(ii.yearStart + i);
          }
          this.work += 31 * 12;
        } else {
          for (let i = 0; i < ii.yearlen; i++) if (ii.dayOk(i)) days.push(ii.yearStart + i);
          this.work += ii.yearlen;
        }
        this.year += r.interval;
        break;
      }
      case MONTHLY: {
        this.guard(daysFromCivil(this.year, this.month, 1) * SECONDS_PER_DAY);
        if (this.done) return;
        ii.rebuild(this.year, this.month);
        for (let i = ii.mrange[this.month - 1] as number, end = ii.mrange[this.month] as number; i < end; i++) if (ii.dayOk(i)) days.push(ii.yearStart + i);
        this.work += 31;
        const m = this.year * 12 + this.month - 1 + r.interval;
        this.year = Math.floor(m / 12);
        this.month = (m % 12) + 1;
        break;
      }
      case WEEKLY: {
        // The period is the WKST week containing this.day; the first period starts at DTSTART's week (O3).
        const start = this.day - pmod((weekday(this.day) + 6) % 7 - r.wkst, 7);
        this.guard(start * SECONDS_PER_DAY);
        if (this.done) return;
        const c = civilFromDays(start);
        ii.rebuild(c.year, c.month);
        for (let j = 0; j < 7; j++) {
          const i = start + j - ii.yearStart;
          if (ii.dayOk(i)) days.push(start + j);
        }
        this.work += 7;
        this.day = start + 7 * r.interval;
        break;
      }
      case DAILY: {
        this.guard(this.day * SECONDS_PER_DAY);
        if (this.done) return;
        if (this.day < ii.yearStart || this.day >= ii.yearStart + ii.yearlen) {
          const c = civilFromDays(this.day);
          ii.rebuild(c.year, c.month);
        }
        if (ii.dayOk(this.day - ii.yearStart)) days.push(this.day);
        this.work += 1;
        this.day += r.interval;
        break;
      }
    }
    this.times = r.timeset;
    this.base = 0;
    if (r.bysetpos) this.setpos(days, r.timeset, 0);
  }

  private setpos(days: readonly number[], times: readonly number[], base: number): void {
    const r = this.r;
    const out: number[] = [];
    const n = times.length;
    if (n === 0 || days.length === 0) {
      this.pos = out;
      return;
    }
    for (const p of r.bysetpos as number[]) {
      let daypos: number;
      let timepos: number;
      if (p < 0) {
        daypos = Math.floor(p / n);
        timepos = p - daypos * n;
      } else {
        daypos = Math.floor((p - 1) / n);
        timepos = (p - 1) % n;
      }
      const idx = daypos < 0 ? days.length + daypos : daypos;
      if (idx < 0 || idx >= days.length) continue;
      const v = (days[idx] as number) * SECONDS_PER_DAY + base + (times[timepos] as number);
      if (!out.includes(v)) out.push(v);
    }
    out.sort((a, b) => a - b);
    this.pos = out.filter((v) => v >= r.dtstart);
  }

  /** HOURLY/MINUTELY/SECONDLY: find the next valid slot, jumping over rejected days, hours and minutes. */
  private fillSlot(): void {
    const r = this.r;
    const ii = this.ii;
    for (;;) {
      const t = this.slot;
      this.guard(t);
      if (this.done) return;
      this.work++;
      const day = Math.floor(t / SECONDS_PER_DAY);
      const sod = t - day * SECONDS_PER_DAY;
      if (day < ii.yearStart || day >= ii.yearStart + ii.yearlen) {
        const c = civilFromDays(day);
        ii.rebuild(c.year, c.month);
      }
      let target = NaN;
      if (!ii.dayOk(day - ii.yearStart)) target = (day + 1) * SECONDS_PER_DAY;
      else {
        const h = Math.floor(sod / 3600);
        const mi = Math.floor((sod % 3600) / 60);
        const s = sod % 60;
        if (r.byhour && !r.byhour[h]) target = t - (sod % 3600) + 3600;
        else if (r.freq >= MINUTELY && r.byminute && !r.byminute[mi]) target = t - s + 60;
        else if (r.freq === SECONDLY && r.bysecond && !r.bysecond[s]) target = t + 1;
      }
      if (Number.isNaN(target)) {
        this.slot = t + this.step;
        if (r.bysetpos) this.setpos([day], r.slotTimes, sod);
        else {
          this.days = [day];
          this.times = r.slotTimes;
          this.base = sod;
        }
        return;
      }
      const k = Math.max(1, Math.ceil((target - t) / this.step));
      this.slot = t + k * this.step;
    }
  }
}
