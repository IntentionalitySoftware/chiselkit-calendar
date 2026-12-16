import { SECONDS_PER_DAY, civilFromSeconds, daysFromCivil, daysInMonth, isValidCivil, localSeconds, weekday } from "../time/civil.ts";
import { parsePosixTz, ruleLocalSeconds, type PosixRule } from "../time/posix.ts";
import { getZone, type Zone } from "../time/zone.ts";
import { canonicalZoneName, linkNames, zoneData, zoneNames } from "../tz/table.ts";
import type { Component, ContentLine } from "./content.ts";

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const DT = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i;

/** Parse DATE or DATE-TIME text into local (or UTC) seconds since 1970-01-01T00:00. */
export function parseLocal(text: string): { local: number; utc: boolean; date: boolean } | undefined {
  const m = DT.exec(text.trim());
  if (!m) return undefined;
  const civil = { year: +m[1]!, month: +m[2]!, day: +m[3]!, hour: +(m[4] ?? 0), minute: +(m[5] ?? 0), second: +(m[6] ?? 0) };
  if (!isValidCivil(civil)) return undefined;
  return { local: localSeconds(civil), utc: m[7] !== undefined, date: m[4] === undefined };
}

/** UTC-OFFSET (RFC 5545 3.3.14): +HHMM[SS] / -HHMM[SS] to seconds east of UTC. */
export function parseOffset(text: string): number | undefined {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(text.trim());
  if (!m) return undefined;
  const s = +m[2]! * 3600 + +m[3]! * 60 + +(m[4] ?? 0);
  if (+m[3]! > 59 || +(m[4] ?? 0) > 59) return undefined;
  if (m[1] === "-" && s === 0) return 0;
  return m[1] === "-" ? -s : s;
}

export function formatOffset(seconds: number): string {
  const sign = seconds < 0 ? "-" : "+";
  const a = Math.abs(seconds);
  const p = (n: number) => String(n).padStart(2, "0");
  const s = a % 60;
  return `${sign}${p(Math.floor(a / 3600))}${p(Math.floor((a % 3600) / 60))}${s ? p(s) : ""}`;
}

type YearlyRule = { months: number[]; byday: { n: number; wd: number }[]; bymonthday: number[]; until?: { at: number; utc: boolean }; count?: number };
type Observance = { start: number; from: number; to: number; rule?: YearlyRule; rdates: number[] };

/** A VTIMEZONE definition evaluated on its own rules (RFC 5545 3.6.5). */
export class CustomZone {
  readonly tzid: string;
  private readonly obs: Observance[];
  private cache: { from: number; to: number; at: number[]; off: number[]; initial: number } | undefined;

  constructor(tzid: string, obs: Observance[]) {
    this.tzid = tzid;
    this.obs = obs;
  }

  /** Onset instants with the offset after each, covering years [y0, y1], plus every one-off onset. */
  private build(y0: number, y1: number) {
    if (this.cache && this.cache.from <= y0 && this.cache.to >= y1) return this.cache;
    const list: [number, number, number][] = [];
    for (const o of this.obs) {
      list.push([o.start - o.from, o.to, o.from]);
      for (const r of o.rdates) list.push([r - o.from, o.to, o.from]);
      if (!o.rule) continue;
      const startYear = civilFromSeconds(o.start).year;
      const first = o.rule.count !== undefined ? startYear : Math.max(startYear, y0 - 1);
      let count = 0;
      const tod = o.start - Math.floor(o.start / SECONDS_PER_DAY) * SECONDS_PER_DAY;
      for (let y = first; y <= y1 + 1; y++) {
        for (const day of yearlyDays(o.rule, y, civilFromSeconds(o.start))) {
          const local = day * SECONDS_PER_DAY + tod;
          if (local < o.start) continue;
          if (o.rule.until && (o.rule.until.utc ? local - o.from : local) > o.rule.until.at) continue;
          if (o.rule.count !== undefined && ++count > o.rule.count) break;
          if (local !== o.start) list.push([local - o.from, o.to, o.from]);
        }
      }
    }
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const at: number[] = [];
    const off: number[] = [];
    const initial = list.length ? (list[0] as [number, number, number])[2] : 0;
    let prev = initial;
    for (const [t, to] of list) {
      if (at.length && at[at.length - 1] === t) {
        off[off.length - 1] = to;
        prev = to;
        continue;
      }
      if (to === prev) continue;
      at.push(t);
      off.push(to);
      prev = to;
    }
    this.cache = { from: y0, to: y1, at, off, initial };
    return this.cache;
  }

  offsetAt(instant: number): number {
    const y = civilFromSeconds(instant).year;
    const c = this.build(Math.min(y, this.cache?.from ?? y), Math.max(y, this.cache?.to ?? y));
    let lo = 0;
    let hi = c.at.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((c.at[mid] as number) <= instant) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? c.initial : (c.off[lo - 1] as number);
  }

  /** Offset changes [instant, before, after] with from <= instant < to. */
  changes(from: number, to: number): [number, number, number][] {
    const c = this.build(civilFromSeconds(from).year, civilFromSeconds(to).year);
    const out: [number, number, number][] = [];
    for (let i = 0; i < c.at.length; i++) {
      const t = c.at[i] as number;
      if (t < from || t >= to) continue;
      const before = i === 0 ? c.initial : (c.off[i - 1] as number);
      const after = c.off[i] as number;
      if (before !== after) out.push([t, before, after]);
    }
    return out;
  }

  /** Instant of a wall time: the first occurrence in an overlap, the pre-gap offset in a gap (RFC 5545 3.3.5). */
  instant(local: number): number {
    const before = this.offsetAt(local - 2 * SECONDS_PER_DAY);
    const offsets = new Set<number>([before, this.offsetAt(local + 2 * SECONDS_PER_DAY)]);
    for (const [, b, a] of this.changes(local - 2 * SECONDS_PER_DAY, local + 2 * SECONDS_PER_DAY)) offsets.add(b).add(a);
    let best = NaN;
    for (const o of offsets) if (this.offsetAt(local - o) === o && !(local - o >= best)) best = local - o;
    if (!Number.isNaN(best)) return best;
    let pre = before;
    for (const [t, b] of this.changes(local - 2 * SECONDS_PER_DAY, local + 2 * SECONDS_PER_DAY)) if (t <= local - b) pre = b;
    return local - pre;
  }
}

/** Days (since epoch) in a year selected by a YEARLY rule; ordinals in BYDAY apply within each month. */
function yearlyDays(rule: YearlyRule, year: number, start: { month: number; day: number }): number[] {
  const out: number[] = [];
  for (const month of rule.months.length ? rule.months : [start.month]) {
    const first = daysFromCivil(year, month, 1);
    const dim = daysInMonth(year, month);
    for (let d = 1; d <= dim; d++) {
      const day = first + d - 1;
      if (rule.bymonthday.length && !rule.bymonthday.some((md) => md === d || md === d - dim - 1)) continue;
      if (rule.byday.length) {
        const wd = weekday(day);
        const nth = Math.floor((d - 1) / 7) + 1;
        const nthLast = -(Math.floor((dim - d) / 7) + 1);
        if (!rule.byday.some((b) => b.wd === wd && (b.n === 0 || b.n === nth || b.n === nthLast))) continue;
      } else if (!rule.bymonthday.length && d !== start.day) continue;
      out.push(day);
    }
  }
  return out.sort((a, b) => a - b);
}

function parseYearly(text: string): YearlyRule | string {
  const rule: YearlyRule = { months: [], byday: [], bymonthday: [] };
  let freq = "";
  for (const part of text.split(";")) {
    if (!part) continue;
    const [k = "", v = ""] = part.split("=");
    const key = k.toUpperCase();
    const val = v.toUpperCase();
    const ints = () => val.split(",").map(Number);
    if (key === "FREQ") freq = val;
    else if (key === "BYMONTH") rule.months = ints();
    else if (key === "BYMONTHDAY") rule.bymonthday = ints();
    else if (key === "BYDAY") {
      for (const item of val.split(",")) {
        const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item);
        if (!m) return `BYDAY ${item}`;
        rule.byday.push({ n: m[1] ? Number(m[1]) : 0, wd: WEEKDAYS.indexOf(m[2] as (typeof WEEKDAYS)[number]) });
      }
    } else if (key === "UNTIL") {
      const u = parseLocal(val);
      if (!u) return `UNTIL ${val}`;
      rule.until = { at: u.date ? u.local + SECONDS_PER_DAY - 1 : u.local, utc: u.utc };
    } else if (key === "COUNT") rule.count = Number(val);
    else if (key === "INTERVAL") {
      if (val !== "1") return `INTERVAL=${val}`;
    } else if (key !== "WKST") return key;
  }
  if (freq !== "YEARLY") return `FREQ=${freq}`;
  if (rule.months.some((m) => !Number.isInteger(m) || m < 1 || m > 12)) return "BYMONTH";
  if (rule.bymonthday.some((d) => !Number.isInteger(d) || d === 0 || Math.abs(d) > 31)) return "BYMONTHDAY";
  if (rule.byday.some((b) => b.n !== 0) && !rule.months.length) return "BYDAY ordinal without BYMONTH";
  if (rule.count !== undefined && !(Number.isInteger(rule.count) && rule.count > 0)) return "COUNT";
  return rule;
}

const prop = (c: Component, name: string): ContentLine | undefined => c.props.find((p) => p.name === name);

/** Evaluate a VTIMEZONE's STANDARD/DAYLIGHT observances. Returns a reason string when unsupported. */
export function parseVtimezone(comp: Component): CustomZone | string {
  const tzid = prop(comp, "TZID")?.value.trim() ?? "";
  const obs: Observance[] = [];
  for (const sub of comp.comps) {
    if (sub.name !== "STANDARD" && sub.name !== "DAYLIGHT") continue;
    const start = parseLocal(prop(sub, "DTSTART")?.value ?? "");
    const from = parseOffset(prop(sub, "TZOFFSETFROM")?.value ?? "");
    const to = parseOffset(prop(sub, "TZOFFSETTO")?.value ?? "");
    if (!start || start.utc || from === undefined || to === undefined) return `${sub.name} needs a local DTSTART, TZOFFSETFROM and TZOFFSETTO`;
    const o: Observance = { start: start.local, from, to, rdates: [] };
    const rrules = sub.props.filter((p) => p.name === "RRULE");
    if (rrules.length > 1) return "more than one RRULE in an observance";
    if (rrules[0]) {
      const r = parseYearly(rrules[0].value);
      if (typeof r === "string") return `unsupported observance RRULE part ${r}`;
      o.rule = r;
    }
    for (const rd of sub.props.filter((p) => p.name === "RDATE")) {
      for (const v of rd.value.split(",")) {
        const t = parseLocal(v);
        if (!t) return `unsupported RDATE ${v}`;
        o.rdates.push(t.utc ? t.local + from : t.local);
      }
    }
    obs.push(o);
  }
  if (!obs.length) return "no STANDARD or DAYLIGHT observance";
  return new CustomZone(tzid, obs);
}

// ---------------------------------------------------------------------------------------------
// Matching a TZID to an IANA zone

/**
 * Tie-break order among zones whose rules are identical over the years in use. Our own list of
 * widely used zones (no external mapping data), most specific first within each rule group.
 */
const PREFERRED = [
  "America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage",
  "Pacific/Honolulu", "America/Halifax", "America/St_Johns", "America/Regina", "America/Mexico_City", "America/Bogota",
  "America/Lima", "America/Caracas", "America/Santiago", "America/Sao_Paulo", "America/Argentina/Buenos_Aires",
  "America/Montevideo", "Atlantic/Azores", "Atlantic/Cape_Verde", "Etc/UTC", "Europe/London", "Europe/Dublin", "Europe/Lisbon",
  "Africa/Casablanca", "Europe/Berlin", "Europe/Paris", "Europe/Madrid", "Europe/Rome", "Europe/Amsterdam", "Europe/Brussels",
  "Europe/Stockholm", "Europe/Warsaw", "Africa/Lagos", "Europe/Athens", "Europe/Helsinki", "Europe/Kyiv", "Europe/Bucharest",
  "Asia/Jerusalem", "Africa/Cairo", "Africa/Johannesburg", "Europe/Istanbul", "Europe/Moscow", "Asia/Riyadh", "Africa/Nairobi",
  "Asia/Tehran", "Asia/Dubai", "Asia/Kabul", "Asia/Karachi", "Asia/Tashkent", "Asia/Kolkata", "Asia/Kathmandu", "Asia/Dhaka",
  "Asia/Yangon", "Asia/Bangkok", "Asia/Jakarta", "Asia/Shanghai", "Asia/Hong_Kong", "Asia/Singapore", "Asia/Taipei",
  "Asia/Manila", "Australia/Perth", "Asia/Tokyo", "Asia/Seoul", "Australia/Darwin", "Australia/Adelaide", "Australia/Brisbane",
  "Australia/Sydney", "Australia/Melbourne", "Australia/Hobart", "Pacific/Guam", "Pacific/Noumea", "Pacific/Auckland",
  "Pacific/Fiji", "Pacific/Tongatapu", "Pacific/Apia", "Pacific/Kiritimati", "Pacific/Pago_Pago",
];
const PREFERRED_RANK = new Map(PREFERRED.map((z, i) => [z, i]));

let lowerNames: Map<string, string> | undefined;
/** IANA name or link, case-insensitively, to its canonical zone. */
function ianaName(text: string): string | undefined {
  const exact = canonicalZoneName(text);
  if (exact) return exact;
  if (!lowerNames) {
    lowerNames = new Map();
    for (const n of [...zoneNames(), ...linkNames()]) lowerNames.set(n.toLowerCase(), canonicalZoneName(n) as string);
  }
  return lowerNames.get(text.toLowerCase());
}

export type ZoneResolution =
  | { kind: "iana"; zone: string; method: "name" | "prefix" | "rules"; tzid: string; years?: [number, number]; exact?: boolean }
  | { kind: "custom"; custom: CustomZone; tzid: string; reason: string }
  | { kind: "unknown"; tzid: string; reason: string };

/**
 * TZID text to an IANA zone without looking at any VTIMEZONE: an IANA name or link (any case), or one
 * with a path prefix such as "/mozilla.org/20070129_1/Europe/Berlin" or "/softwarestudio.org/Olson_20011030_5/America/Chicago".
 */
export function ianaFromTzid(tzid: string): { zone: string; method: "name" | "prefix" } | undefined {
  const text = tzid.trim();
  const direct = ianaName(text);
  if (direct) return { zone: direct, method: "name" };
  const parts = text.split("/").filter(Boolean);
  for (let k = 1; k < parts.length; k++) {
    const tail = parts.slice(k).join("/");
    if (!tail.includes("/") && parts.length - k === 1 && !/^(UTC|GMT|UCT|Zulu|Universal)$/i.test(tail)) continue;
    const z = ianaName(tail);
    if (z) return { zone: z, method: "prefix" };
  }
  return undefined;
}

const words = (text: string) => ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

/**
 * Match a VTIMEZONE's rules against every zone of the pinned tzdb over years [y0, y1] (UTC calendar
 * years). Exact agreement over all years wins. Otherwise a zone must agree in every year from
 * refYear-1 on (the years that matter for current and future instances) and the one agreeing in the
 * most years wins. Ties among identical zones break on a city name in the TZID text, then our
 * preferred-zone list, then Etc/ zones for fixed offsets, then name order.
 */
export function matchCustomZone(custom: CustomZone, y0: number, y1: number, refYear: number): { zone: string; exact: boolean } | undefined {
  const span = Math.min(y1 - y0, 400);
  const years: number[] = [];
  for (let y = y1 - span; y <= y1; y++) years.push(y);
  const bounds = years.map((y) => [daysFromCivil(y, 1, 1) * SECONDS_PER_DAY, daysFromCivil(y + 1, 1, 1) * SECONDS_PER_DAY] as const);
  const want = bounds.map(([a, b]) => ({ start: custom.offsetAt(a), changes: custom.changes(a, b) }));
  const required = years.map((y) => y >= refYear - 1);
  const results: { zone: string; score: number; exact: boolean }[] = [];
  for (const name of zoneNames()) {
    if (!name.includes("/")) continue;
    const zone = getZone(name) as Zone;
    let score = 0;
    let ok = true;
    for (let i = 0; i < years.length; i++) {
      const [a, b] = bounds[i] as readonly [number, number];
      const w = want[i] as { start: number; changes: [number, number, number][] };
      let same = zone.offsetAt(a) === w.start;
      if (same) {
        const got = zone.changes(a - 1, b).filter(([t]) => t >= a);
        same = got.length === w.changes.length && got.every(([t, x, y], k) => {
          const c = w.changes[k] as [number, number, number];
          return c[0] === t && c[1] === x && c[2] === y;
        });
      }
      if (same) score++;
      else if (required[i]) {
        ok = false;
        break;
      }
    }
    if (ok && score > 0) results.push({ zone: name, score, exact: score === years.length });
  }
  if (!results.length) return undefined;
  const best = Math.max(...results.map((r) => r.score));
  const hint = words(custom.tzid);
  const ranked = results
    .filter((r) => r.score === best)
    .map((r) => {
      const city = words(r.zone.split("/").pop() as string);
      const pos = city.trim() ? hint.indexOf(city) : -1;
      return { ...r, hint: pos < 0 ? Infinity : pos, pref: PREFERRED_RANK.get(r.zone) ?? Infinity, etc: r.zone.startsWith("Etc/") ? 0 : 1 };
    })
    .sort((a, b) => a.hint - b.hint || a.pref - b.pref || a.etc - b.etc || (a.zone < b.zone ? -1 : a.zone > b.zone ? 1 : 0));
  const top = ranked[0] as { zone: string; exact: boolean };
  return { zone: top.zone, exact: top.exact };
}

// ---------------------------------------------------------------------------------------------
// Generating a VTIMEZONE from the pinned tzdb

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
function formatLocal(local: number): string {
  const c = civilFromSeconds(local);
  return `${pad(c.year, 4)}${pad(c.month)}${pad(c.day)}T${pad(c.hour)}${pad(c.minute)}${pad(c.second)}`;
}

/** Names in a POSIX TZ string: [std, dst]. */
function posixNames(footer: string): [string, string] {
  const name = (s: string): [string, string] => {
    if (s.startsWith("<")) {
      const e = s.indexOf(">");
      return [s.slice(1, e), s.slice(e + 1)];
    }
    const m = /^[A-Za-z]+/.exec(s);
    return [m ? m[0] : "", s.slice(m ? m[0].length : 0)];
  };
  const [std, rest] = name(footer);
  const after = rest.replace(/^[+-]?[\d:]+/, "");
  const [dst] = name(after);
  return [std, dst];
}

/** RRULE text for a POSIX M rule, with the local DTSTART time-of-day; undefined when RRULE cannot express it. */
function posixRrule(rule: PosixRule): string | undefined {
  if (rule.kind !== "M") return undefined;
  const k = Math.floor(rule.time / SECONDS_PER_DAY);
  const n = rule.week === 5 ? -1 : rule.week;
  if (k === 0) return `FREQ=YEARLY;BYMONTH=${rule.month};BYDAY=${n}${WEEKDAYS[rule.day]}`;
  if (rule.month === 2) return undefined;
  const dim = daysInMonth(2001, rule.month);
  const lo = (rule.week === 5 ? dim - 6 : (rule.week - 1) * 7 + 1) + k;
  const hi = (rule.week === 5 ? dim : rule.week * 7) + k;
  if (lo < 1 || hi > dim) return undefined;
  const days: number[] = [];
  for (let d = lo; d <= hi; d++) days.push(d);
  return `FREQ=YEARLY;BYMONTH=${rule.month};BYDAY=${WEEKDAYS[(((rule.day + k) % 7) + 7) % 7]};BYMONTHDAY=${days.join(",")}`;
}

/**
 * VTIMEZONE content lines (unfolded) for a tzdb zone, valid for every instant from 1 January of
 * fromYear on. The first observance is the last offset change at or before that date, so the offset
 * in force there is stated explicitly rather than implied. Explicit tzdb transitions are one
 * observance each; the zone's POSIX footer becomes two yearly RRULE observances (or explicit
 * transitions through untilYear when RRULE cannot express it). A zone that never changes gets one
 * observance dated 1970-01-01.
 */
export function vtimezoneLines(zoneName: string, fromYear: number, untilYear: number): string[] {
  const data = zoneData(zoneName);
  if (!data) throw new Error(`unknown zone ${zoneName}`);
  const from = daysFromCivil(fromYear, 1, 1) * SECONDS_PER_DAY;
  const types = data.types;
  const typeAt = (i: number) => (i < 0 ? types[0] : types[data.typeIndex[i] as number]) as { offset: number; dst: boolean; abbr: string };
  type Obs = { at: number; local: number; dst: boolean; from: number; to: number; abbr: string; rrule?: string | undefined };
  const explicit: Obs[] = [];
  const n = data.transitions.length;
  for (let i = 0; i < n; i++) {
    const at = data.transitions[i] as number;
    const prev = typeAt(i - 1);
    const next = typeAt(i);
    if (prev.offset === next.offset && prev.dst === next.dst && prev.abbr === next.abbr) continue;
    explicit.push({ at, local: at + prev.offset, dst: next.dst, from: prev.offset, to: next.offset, abbr: next.abbr });
  }
  const lastExplicit = n ? (data.transitions[n - 1] as number) : -Infinity;
  const tz = parsePosixTz(data.footer);
  const footer: Obs[] = [];
  let rules: [string, string] | undefined;
  if (tz?.dst) {
    const dst = tz.dst;
    const [stdName, dstName] = posixNames(data.footer);
    const startRule = posixRrule(dst.start);
    const endRule = posixRrule(dst.end);
    if (startRule && endRule) rules = [startRule, endRule];
    const firstYear = Number.isFinite(lastExplicit) ? Math.max(fromYear - 1, civilFromSeconds(lastExplicit).year) : fromYear - 1;
    for (let y = firstYear; y <= Math.max(untilYear, fromYear + 2); y++) {
      const s = ruleLocalSeconds(dst.start, y);
      const e = ruleLocalSeconds(dst.end, y);
      footer.push({ at: s - tz.std, local: s, dst: true, from: tz.std, to: dst.offset, abbr: dstName, rrule: startRule });
      footer.push({ at: e - dst.offset, local: e, dst: false, from: dst.offset, to: tz.std, abbr: stdName, rrule: endRule });
    }
  }
  const all = [...explicit, ...footer.filter((o) => o.at > lastExplicit)].sort((a, b) => a.at - b.at);
  let t0 = -Infinity;
  for (const o of all) if (o.at <= from) t0 = o.at;
  const lines: string[] = ["BEGIN:VTIMEZONE", `TZID:${zoneName}`];
  const emit = (o: Obs, rrule?: string) => {
    const kind = o.dst ? "DAYLIGHT" : "STANDARD";
    lines.push(`BEGIN:${kind}`, `DTSTART:${formatLocal(o.local)}`);
    if (rrule) lines.push(`RRULE:${rrule}`);
    lines.push(`TZOFFSETFROM:${formatOffset(o.from)}`, `TZOFFSETTO:${formatOffset(o.to)}`);
    if (o.abbr) lines.push(`TZNAME:${o.abbr}`);
    lines.push(`END:${kind}`);
  };
  let count = 0;
  if (t0 === -Infinity && all.length) {
    const t = typeAt(-1);
    emit({ at: from, local: from + t.offset, dst: t.dst, from: t.offset, to: t.offset, abbr: t.abbr });
    count++;
  }
  for (const o of explicit) if (o.at >= t0) {
    emit(o);
    count++;
  }
  const future = footer.filter((o) => o.at > lastExplicit && o.at >= t0).sort((a, b) => a.at - b.at);
  if (rules) {
    const firstDst = future.find((o) => o.dst);
    const firstStd = future.find((o) => !o.dst);
    for (const o of [firstDst, firstStd].filter((x): x is Obs => x !== undefined).sort((a, b) => a.at - b.at)) {
      emit(o, o.rrule);
      count++;
    }
  } else {
    for (const o of future) {
      if (civilFromSeconds(o.at).year > untilYear) continue;
      emit(o);
      count++;
    }
  }
  if (!count) {
    const t = typeAt(-1);
    const offset = tz && !n ? tz.std : t.offset;
    emit({ at: 0, local: Math.min(0, from + offset), dst: false, from: offset, to: offset, abbr: tz && !n ? posixNames(data.footer)[0] : t.abbr });
  }
  lines.push("END:VTIMEZONE");
  return lines;
}

