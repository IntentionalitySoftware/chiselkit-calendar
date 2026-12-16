import { failure, type Failure, type Outcome } from "../errors.ts";
import { LIMITS } from "../limits.ts";
import type { Event, Override, RdateValue } from "../schema.ts";
import { SECONDS_PER_DAY } from "../time/civil.ts";
import { exactSeconds, nominalDays, parseDuration, type DurationValue } from "../time/duration.ts";
import { formatTime, parseTime, startOfDay, type TimeValue } from "../time/value.ts";
import { getZone, type Zone } from "../time/zone.ts";
import { ExpansionError, RuleIterator, compileRule, type CompiledRule } from "./rule.ts";

/**
 * Where an instance came from, for trace():
 * - single: a non-recurring event's DTSTART;
 * - rrule: the n-th instance of the RRULE, counted as COUNT counts them (DTSTART is n = 0);
 * - rdate: the RDATE value at event.rdate[index];
 * - override: the RECURRENCE-ID override stored at event.ov[key].
 */
export type InstanceSource =
  | { kind: "single" }
  | { kind: "rrule"; n: number }
  | { kind: "rdate"; index: number }
  | { kind: "override"; key: string };

/** One occurrence. from/to are epoch seconds, [from, to). start/end are compact CalTime text. */
export type Instance = {
  uid: string;
  /** RECURRENCE-ID: the original start, in the form of the series DTSTART. */
  recurrenceId: string;
  start: string;
  end: string;
  from: number;
  to: number;
  source: InstanceSource;
  /** Key (in event.ov) of the RANGE=THISANDFUTURE override that moved or reshaped this instance. */
  future?: string;
};

type Dur = { days: number; exact: number };
type Resolver = (wall: number) => number;
type Ov = { key: number; wall: number; keyText: string; ov: Override; start: TimeValue; dur: Dur; mode: "wall" | "day" | "exact"; delta: number; from: number; to: number; startText: string; endText: string };
type Base = { key: number; wall: number; source: InstanceSource; dur: Dur; period?: true };

/** Slack in seconds for ordering and window bounds (covers zone offsets and DST shifts). */
const SLACK = 2 * SECONDS_PER_DAY;

function parseDur(text: string): Outcome<DurationValue> {
  const d = parseDuration(text);
  return d ? { ok: true, value: d } : failure("InvalidTime", `bad DURATION ${text}`, { value: text });
}

const durOf = (d: DurationValue): Dur => ({ days: nominalDays(d), exact: exactSeconds(d) });
const approx = (d: Dur) => Math.abs(d.days) * SECONDS_PER_DAY + Math.abs(d.exact) + 7200;

function bad(f: Failure, uid: string): Failure {
  return { ...f, details: { ...(f.details ?? {}), uid } };
}

type SeriesInit = {
  uid: string;
  event: Event;
  kind: TimeValue["kind"];
  timeline: "instant" | "wall";
  zone: Zone | null;
  evalZone: Zone | null;
  startWall: number;
  startKey: number;
  rule: CompiledRule | null;
  count: number | undefined;
  until: { wall: boolean; value: number; exclusive: boolean } | null;
  dur: Dur;
  rdates: Base[];
  exKeys: Set<number>;
  exDays: Set<number>;
  overrides: Ov[];
  exact: Map<number, Ov>;
  futures: Ov[];
  /** Upper bound on how far an instance's start or end can sit from its key (durations and THISANDFUTURE shifts). */
  reach: number;
  /** How far before its key an instance can start: THISANDFUTURE shifts, plus a day for wall-clock keys (zone offsets). */
  lead: number;
  /** Key of any value in this series' key domain. */
  keyOf: (v: TimeValue) => number;
};

/** A compiled series: values parsed, keys resolved, ready to stream instances. */
export class Series {
  /** instant: keys are epoch seconds (zoned and UTC DTSTART); wall: keys are wall seconds (floating and DATE DTSTART). */
  readonly d: SeriesInit;
  readonly uid: string;
  readonly kind: TimeValue["kind"];
  readonly timeline: "instant" | "wall";
  readonly zone: Zone | null;
  readonly evalZone: Zone | null;

  private constructor(d: SeriesInit) {
    this.d = d;
    this.uid = d.uid;
    this.kind = d.kind;
    this.timeline = d.timeline;
    this.zone = d.zone;
    this.evalZone = d.evalZone;
  }

  static compile(uid: string, event: Event, evalZoneName: string | undefined): Outcome<Series> {
    const r = compileSeries(uid, event, evalZoneName);
    return r.ok ? { ok: true, value: new Series(r.value) } : bad(r, uid);
  }

  /** Wall time of a key in the series display zone (DTSTART zone, UTC, or wall for floating/DATE). */
  wallOf(key: number): number {
    if (this.timeline === "wall") return key;
    return this.zone ? this.zone.toLocal(key) : key;
  }

  /** Instant of a base wall time (D1 already applied by the caller). */
  instantOf(key: number): number {
    if (this.timeline === "instant") return key;
    const z = this.evalZone as Zone;
    return this.kind === "date" ? startOfDay(z, Math.floor(key / SECONDS_PER_DAY)) : z.instant(key, "compatible");
  }

  /** Canonical text of a wall time in the DTSTART form. */
  text(wall: number): string {
    return textOf(this.kind, wall, this.zone);
  }

  excluded(key: number, wall: number): boolean {
    return this.d.exKeys.has(key) || (this.d.exDays.size > 0 && this.d.exDays.has(Math.floor(wall / SECONDS_PER_DAY)));
  }

  futureFor(key: number): Ov | undefined {
    const f = this.d.futures;
    let lo = 0;
    let hi = f.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((f[mid] as Ov).key < key) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 ? f[lo - 1] : undefined;
  }

  /** Base instance (rule or RDATE), possibly reshaped by a THISANDFUTURE override. */
  baseInstance(b: Base): Instance {
    const rid = this.text(b.wall);
    const f = this.d.futures.length ? this.futureFor(b.key) : undefined;
    if (f) return this.transform(b, rid, f);
    const from = this.instantOf(b.key);
    const resolver = this.resolver();
    const [to, endWall] = endOf(this.kind, from, b.wall, b.dur, resolver, this.endZone());
    return { uid: this.uid, recurrenceId: rid, start: rid, end: textOf(this.kind, endWall, this.zone), from, to, source: b.source };
  }

  private transform(b: Base, rid: string, f: Ov): Instance {
    const s = f.start;
    let from: number;
    let wall: number;
    let kind: TimeValue["kind"] = s.kind;
    let zone: Zone | null = s.kind === "zoned" ? (getZone(s.zone) as Zone) : null;
    const evalZone = this.evalZone;
    if (f.mode === "wall") {
      wall = b.wall + f.delta;
      from = this.resolver()(wall);
    } else if (f.mode === "day") {
      wall = b.wall + f.delta * SECONDS_PER_DAY;
      from = startOfDay(evalZone as Zone, Math.floor(wall / SECONDS_PER_DAY));
    } else {
      from = this.instantOf(b.key) + f.delta;
      if (s.kind === "zoned") wall = (zone as Zone).toLocal(from);
      else if (s.kind === "utc") wall = from;
      else if (evalZone) wall = evalZone.toLocal(from);
      else wall = from;
      if (s.kind === "date") {
        kind = "date";
        wall = Math.floor(wall / SECONDS_PER_DAY) * SECONDS_PER_DAY;
      }
    }
    const resolver = resolverFor(kind, zone, evalZone);
    const endZone = kind === "zoned" ? zone : kind === "floating" ? evalZone : null;
    if (kind !== "zoned") zone = null;
    const [to, endWall] = endOf(kind, from, wall, f.dur, resolver, endZone);
    return { uid: this.uid, recurrenceId: rid, start: textOf(kind, wall, zone), end: textOf(kind, endWall, zone), from, to, source: b.source, future: f.keyText };
  }

  resolver(): Resolver {
    return resolverFor(this.kind, this.zone, this.evalZone);
  }

  private endZone(): Zone | null {
    return this.kind === "zoned" ? this.zone : this.kind === "floating" ? this.evalZone : null;
  }

  /** The rule's instances (D1 applied, COUNT and UNTIL honoured), DTSTART first, ascending. */
  ruleStream(from = -Infinity): RuleStream {
    return new RuleStream(this, from);
  }
}

function resolverFor(kind: TimeValue["kind"], zone: Zone | null, evalZone: Zone | null): Resolver {
  if (kind === "zoned") return (w) => (zone as Zone).instant(w, "compatible");
  if (kind === "utc") return (w) => w;
  if (kind === "date") return (w) => startOfDay(evalZone as Zone, Math.floor(w / SECONDS_PER_DAY));
  return (w) => (evalZone as Zone).instant(w, "compatible");
}

/** [end instant, end wall] of an instance starting at (from, wall) with duration d. */
function endOf(kind: TimeValue["kind"], from: number, wall: number, d: Dur, resolve: Resolver, zone: Zone | null): [number, number] {
  if (kind === "date") {
    const day = Math.floor(wall / SECONDS_PER_DAY) + d.days;
    return [resolve(day * SECONDS_PER_DAY), day * SECONDS_PER_DAY];
  }
  const to = (d.days ? resolve(wall + d.days * SECONDS_PER_DAY) : from) + d.exact;
  if (kind === "utc") return [to, to];
  return [to, zone ? zone.toLocal(to) : wall + d.days * SECONDS_PER_DAY + d.exact];
}

function textOf(kind: TimeValue["kind"], wall: number, zone: Zone | null): string {
  switch (kind) {
    case "zoned":
      return formatTime({ kind: "zoned", local: wall, zone: (zone as Zone).name });
    case "utc":
      return formatTime({ kind: "utc", instant: wall });
    case "floating":
      return formatTime({ kind: "floating", local: wall });
    case "date":
      return formatTime({ kind: "date", day: Math.floor(wall / SECONDS_PER_DAY) });
  }
}

const wallOfValue = (v: TimeValue): number =>
  v.kind === "date" ? v.day * SECONDS_PER_DAY : v.kind === "utc" ? v.instant : v.local;

/** The rule's instances in key order: DTSTART (n = 0), then the generated ones, with D1, COUNT and UNTIL applied. */
export class RuleStream {
  private readonly s: Series;
  private readonly it: RuleIterator | null;
  private n = 0;
  private started = false;
  private ended = false;
  private held: Base | null = null;
  private wall = 0;

  constructor(s: Series, from: number) {
    this.s = s;
    this.it = s.d.rule ? new RuleIterator(s.d.rule) : null;
    if (this.it && s.d.count === undefined && Number.isFinite(from)) this.it.seek(from - SLACK);
  }

  get work(): number {
    return this.it?.work ?? 0;
  }

  /** Drop rule instances with key < lo without allocating them (COUNT rules walk from DTSTART). */
  skipBefore(lo: number): void {
    const s = this.s;
    if (!this.started) {
      if (s.d.startKey >= lo) return;
      this.started = true;
      this.n = 1;
    }
    for (;;) {
      const key = this.nextKey();
      if (Number.isNaN(key)) return;
      if (key >= lo) {
        this.held = { key, wall: this.wall, source: { kind: "rrule", n: this.n - 1 }, dur: s.d.dur };
        return;
      }
    }
  }

  next(): Base | null {
    const s = this.s;
    if (this.held) {
      const h = this.held;
      this.held = null;
      return h;
    }
    if (!this.started) {
      this.started = true;
      this.n = 1;
      return { key: s.d.startKey, wall: s.d.startWall, source: s.d.rule ? { kind: "rrule", n: 0 } : { kind: "single" }, dur: s.d.dur };
    }
    const key = this.nextKey();
    if (Number.isNaN(key)) return null;
    return { key, wall: this.wall, source: { kind: "rrule", n: this.n - 1 }, dur: s.d.dur };
  }

  /** Key of the next counted rule instance (its wall in this.wall), or NaN at the end. */
  private nextKey(): number {
    const s = this.s;
    const it = this.it;
    if (!it || this.ended) return NaN;
    const d = s.d;
    const zone = s.zone;
    const u = d.until;
    const instantKeys = s.timeline === "instant" && zone !== null;
    for (;;) {
      if (d.count !== undefined && this.n >= d.count) {
        this.ended = true;
        return NaN;
      }
      const w = it.next();
      if (Number.isNaN(w)) {
        this.ended = true;
        return NaN;
      }
      if (w === d.startWall) continue;
      if (u) {
        const v = u.wall ? w : zone ? zone.instant(w, "compatible") : w;
        if (u.exclusive ? v >= u.value : v > u.value) {
          this.ended = true;
          return NaN;
        }
      }
      let key = w;
      if (instantKeys) {
        key = (zone as Zone).instant(w, "skip");
        if (Number.isNaN(key)) continue;
      }
      this.n++;
      this.wall = w;
      return key;
    }
  }
}

function compileSeries(uid: string, ev: Event, evalZoneName: string | undefined): Outcome<SeriesInit> {
  const startR = parseTime(ev.start);
  if (!startR.ok) return startR;
  const start = startR.value;
  const kind = start.kind;
  let evalZone: Zone | null = null;
  if (evalZoneName !== undefined) {
    const z = getZone(evalZoneName);
    if (!z) return failure("InvalidZone", `unknown evaluation zone ${evalZoneName}`, { zone: evalZoneName });
    evalZone = z;
  }
  if ((kind === "floating" || kind === "date") && !evalZone) return failure("InvalidZone", "a floating or all-day series needs an evaluation zone");
  const zone = kind === "zoned" ? (getZone(start.zone) as Zone) : null;
  const timeline = kind === "zoned" || kind === "utc" ? "instant" : "wall";
  const startWall = wallOfValue(start);
  const ctxResolve = resolverFor(kind, zone, evalZone);

  /** Key of any value in this series' key domain (§3.3.5 for zoned and floating values). */
  const keyOf = (v: TimeValue): number => {
    if (timeline === "instant") {
      switch (v.kind) {
        case "utc":
          return v.instant;
        case "zoned":
          return (getZone(v.zone) as Zone).instant(v.local, "compatible");
        case "floating":
          return zone ? zone.instant(v.local, "compatible") : v.local;
        case "date":
          return zone ? zone.instant(v.day * SECONDS_PER_DAY, "compatible") : v.day * SECONDS_PER_DAY;
      }
    }
    switch (v.kind) {
      case "floating":
        return v.local;
      case "date":
        return v.day * SECONDS_PER_DAY;
      case "utc":
        return (evalZone as Zone).toLocal(v.instant);
      case "zoned":
        return (evalZone as Zone).toLocal((getZone(v.zone) as Zone).instant(v.local, "compatible"));
    }
  };
  const wallOfKey = (key: number) => (timeline === "wall" ? key : zone ? zone.toLocal(key) : key);
  /** Wall time of a value as written when it has the DTSTART form (so a nonexistent RDATE or RECURRENCE-ID keeps its text), else of its key. */
  const writtenWall = (v: TimeValue): number => {
    if (v.kind === kind && (v.kind !== "zoned" || v.zone === (zone as Zone).name)) return wallOfValue(v);
    return wallOfKey(keyOf(v));
  };
  const instantOfKey = (key: number) => (timeline === "instant" ? key : ctxResolve(key));

  // Instance duration (RFC 5545 §3.3.10: DTEND gives an exact duration, DURATION a nominal one).
  let dur: Dur = kind === "date" ? { days: 1, exact: 0 } : { days: 0, exact: 0 };
  if (ev.end !== undefined && ev.dur !== undefined) return failure("InvalidTime", "an event has either DTEND or DURATION, not both");
  if (ev.end !== undefined) {
    const e = parseTime(ev.end);
    if (!e.ok) return e;
    const d = spanOf(start, e.value, instantOfKey(keyOf(start)), keyOf, instantOfKey);
    if (!d.ok) return d;
    dur = d.value;
  } else if (ev.dur !== undefined) {
    const d = parseDur(ev.dur);
    if (!d.ok) return d;
    if (d.value.sign < 0 && (d.value.weeks || d.value.days || d.value.seconds)) return failure("InvalidTime", `an event DURATION cannot be negative (${ev.dur})`);
    dur = durOf(d.value);
    if (kind === "date" && dur.exact !== 0) return failure("InvalidTime", `a DATE event cannot take a duration with a time part (${ev.dur})`);
  }
  let reach = approx(dur);

  let rule: CompiledRule | null = null;
  let count: number | undefined;
  let until: SeriesInit["until"] = null;
  if (ev.rrule) {
    const { count: c, until: u, ...rest } = ev.rrule;
    const compiled = compileRule(rest, startWall, kind === "date");
    if (!compiled.ok) return compiled;
    rule = compiled.value;
    count = c;
    if (u !== undefined) {
      const uv = parseTime(u);
      if (!uv.ok) return failure("InvalidRecurrence", `bad UNTIL ${u}`, { until: u });
      until = untilBound(uv.value, timeline, zone ?? (kind === "utc" ? (getZone("Etc/UTC") as Zone) : null));
    }
  }

  const rdates: Base[] = [];
  for (const [index, r] of (ev.rdate ?? []).entries()) {
    const p = rdateValue(r, keyOf, instantOfKey);
    if (!p.ok) return p;
    const key = keyOf(p.value.start);
    const base: Base = { key, wall: writtenWall(p.value.start), source: { kind: "rdate", index }, dur: p.value.dur ?? dur };
    if (p.value.dur) base.period = true;
    rdates.push(base);
    if (p.value.dur) reach = Math.max(reach, approx(p.value.dur));
  }
  rdates.sort((a, b) => a.key - b.key || (a.source as { index: number }).index - (b.source as { index: number }).index);

  const exKeys = new Set<number>();
  const exDays = new Set<number>();
  for (const x of ev.exdate ?? []) {
    const v = parseTime(x);
    if (!v.ok) return v;
    if (v.value.kind === "date" && kind !== "date") exDays.add(v.value.day);
    else exKeys.add(keyOf(v.value));
  }

  const overrides: Ov[] = [];
  const exact = new Map<number, Ov>();
  const futures: Ov[] = [];
  let shift = 0;
  for (const [keyText, ov] of Object.entries(ev.ov ?? {})) {
    const k = parseTime(keyText);
    if (!k.ok) return k;
    const s = parseTime(ov.start);
    if (!s.ok) return s;
    if ((s.value.kind === "floating" || s.value.kind === "date") && !evalZone) return failure("InvalidZone", "a floating or all-day override needs an evaluation zone");
    const key = keyOf(k.value);
    let od: Dur = s.value.kind === "date" ? { days: 1, exact: 0 } : { days: 0, exact: 0 };
    let endText: string;
    const sResolve = resolverFor(s.value.kind, s.value.kind === "zoned" ? (getZone(s.value.zone) as Zone) : null, evalZone);
    const from = sResolve(wallOfValue(s.value));
    if (ov.end !== undefined && ov.dur !== undefined) return failure("InvalidTime", "an override has either DTEND or DURATION, not both");
    if (ov.end !== undefined) {
      const e = parseTime(ov.end);
      if (!e.ok) return e;
      if ((e.value.kind === "date") !== (s.value.kind === "date")) return failure("InvalidTime", `override DTEND ${ov.end} must have the type of its DTSTART ${ov.start}`);
      od = s.value.kind === "date" ? { days: (e.value as { day: number }).day - (s.value as { day: number }).day, exact: 0 } : { days: 0, exact: valueInstant(e.value, evalZone) - from };
      endText = formatTime(e.value);
    } else if (ov.dur !== undefined) {
      const d = parseDur(ov.dur);
      if (!d.ok) return d;
      od = durOf(d.value);
      endText = "";
    } else endText = "";
    const sz = s.value.kind === "zoned" ? (getZone(s.value.zone) as Zone) : null;
    const endZone = s.value.kind === "zoned" ? sz : s.value.kind === "floating" ? evalZone : null;
    const [to, endWall] = endOf(s.value.kind, from, wallOfValue(s.value), od, sResolve, endZone);
    if (!endText) endText = textOf(s.value.kind, endWall, sz);
    // THISANDFUTURE: how later instances move (wall-clock in the same zone, whole days for DATE, else exact time).
    let mode: Ov["mode"] = "exact";
    let delta = 0;
    const sv = s.value;
    if ((kind === "zoned" && sv.kind === "zoned" && sv.zone === (zone as Zone).name) || (kind === "floating" && sv.kind === "floating")) {
      mode = "wall";
      delta = sv.local - writtenWall(k.value);
    } else if (kind === "date" && sv.kind === "date") {
      mode = "day";
      delta = sv.day - Math.floor(writtenWall(k.value) / SECONDS_PER_DAY);
    } else delta = from - instantOfKey(key);
    const entry: Ov = { key, wall: writtenWall(k.value), keyText, ov, start: sv, dur: od, mode, delta, from, to, startText: formatTime(sv), endText };
    overrides.push(entry);
    exact.set(key, entry);
    if (ov.range === "THISANDFUTURE") {
      futures.push(entry);
      shift = Math.max(shift, Math.abs(mode === "day" ? delta * SECONDS_PER_DAY : delta) + 7200);
      reach = Math.max(reach, approx(od));
    }
  }
  futures.sort((a, b) => a.key - b.key);
  overrides.sort((a, b) => a.from - b.from || a.key - b.key);

  return {
    ok: true,
    value: {
      uid,
      event: ev,
      kind,
      timeline,
      zone,
      evalZone,
      startWall,
      startKey: keyOf(start),
      rule,
      count,
      until,
      dur,
      rdates,
      exKeys,
      exDays,
      overrides,
      exact,
      futures,
      reach: reach + shift,
      lead: shift + (timeline === "wall" ? SECONDS_PER_DAY : 0),
      keyOf,
    },
  };
}

function valueInstant(v: TimeValue, evalZone: Zone | null): number {
  switch (v.kind) {
    case "utc":
      return v.instant;
    case "zoned":
      return (getZone(v.zone) as Zone).instant(v.local, "compatible");
    case "floating":
      return (evalZone as Zone).instant(v.local, "compatible");
    case "date":
      return startOfDay(evalZone as Zone, v.day);
  }
}

/** Duration between a start and an end value: whole days for DATE, exact seconds otherwise. */
function spanOf(start: TimeValue, end: TimeValue, startInstant: number, keyOf: (v: TimeValue) => number, instantOfKey: (k: number) => number): Outcome<Dur> {
  if ((start.kind === "date") !== (end.kind === "date")) return failure("InvalidTime", `DTEND ${formatTime(end)} must have the value type of DTSTART ${formatTime(start)}`);
  if (start.kind === "date") {
    const days = (end as { day: number }).day - start.day;
    if (days < 0) return failure("InvalidTime", `DTEND ${formatTime(end)} is before DTSTART`);
    return { ok: true, value: { days, exact: 0 } };
  }
  const exact = instantOfKey(keyOf(end)) - startInstant;
  if (exact < 0) return failure("InvalidTime", `DTEND ${formatTime(end)} is before DTSTART ${formatTime(start)}`);
  return { ok: true, value: { days: 0, exact } };
}

function rdateValue(r: RdateValue, keyOf: (v: TimeValue) => number, instantOfKey: (k: number) => number): Outcome<{ start: TimeValue; dur?: Dur }> {
  if (typeof r === "string") {
    const v = parseTime(r);
    return v.ok ? { ok: true, value: { start: v.value } } : v;
  }
  const s = parseTime(r.start);
  if (!s.ok) return s;
  if ("end" in r) {
    const e = parseTime(r.end);
    if (!e.ok) return e;
    const d = spanOf(s.value, e.value, instantOfKey(keyOf(s.value)), keyOf, instantOfKey);
    return d.ok ? { ok: true, value: { start: s.value, dur: d.value } } : d;
  }
  const d = parseDur(r.dur);
  if (!d.ok) return d;
  if (d.value.sign < 0 && (d.value.weeks || d.value.days || d.value.seconds)) return failure("InvalidTime", `an RDATE PERIOD cannot be negative (${r.dur})`);
  return { ok: true, value: { start: s.value, dur: durOf(d.value) } };
}

/**
 * UNTIL as a bound in the series key domain (U1, U2 in docs/deviations.md):
 * - zoned/UTC DTSTART: a UTC or zoned UNTIL is an instant; a floating UNTIL is that wall time in the
 *   DTSTART zone (§3.3.5); a DATE UNTIL includes that whole local day (up to 23:59:59).
 * - floating/DATE DTSTART: every UNTIL is compared by its wall-clock digits, as written; a DATE
 *   UNTIL includes the whole day.
 */
function untilBound(u: TimeValue, timeline: "instant" | "wall", zone: Zone | null): { wall: boolean; value: number; exclusive: boolean } {
  if (timeline === "wall") return u.kind === "date" ? { wall: true, value: (u.day + 1) * SECONDS_PER_DAY, exclusive: true } : { wall: true, value: wallOfValue(u), exclusive: false };
  const z = zone as Zone;
  switch (u.kind) {
    case "utc":
      return { wall: false, value: u.instant, exclusive: false };
    case "zoned":
      return { wall: false, value: (getZone(u.zone) as Zone).instant(u.local, "compatible"), exclusive: false };
    case "floating":
      return { wall: false, value: z.instant(u.local, "compatible"), exclusive: false };
    case "date":
      return { wall: false, value: z.instant((u.day + 1) * SECONDS_PER_DAY - 1, "compatible"), exclusive: false };
  }
}
export { ExpansionError };
