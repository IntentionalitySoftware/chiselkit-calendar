import { canonicalBytes, canonicalJson } from "./canonical.ts";
import { failure, type Failure, type Outcome } from "./errors.ts";
import { importIcs, type ImportReport } from "./ics/import.ts";
import { baseCandidate, isRecurring, locate, type Located } from "./instances.ts";
import { LIMITS } from "./limits.ts";
import { Series } from "./recur/series.ts";
import { splitSeries } from "./recur/split.ts";
import { CalAddress, Event as EventSchema, type Availability, type Calendar, type Change, type Edit, type Event, type EventPatch, type ImportSummary, type Override, type RdateValue, type Resource, type State } from "./schema.ts";
import { SECONDS_PER_DAY } from "./time/civil.ts";
import { formatDuration } from "./time/duration.ts";
import { difference, eventEnd, formatTime, parseTime, type TimeValue } from "./time/value.ts";
import { compareTzdb } from "./engine.ts";
import { TZDB_VERSION, canonicalZoneName } from "./tz/table.ts";
import { affectedWindow } from "./window.ts";

type Coll = "cals" | "events" | "res" | "avail";
type Rec = { cals: Calendar; events: Event; res: Resource; avail: Availability };
const COLLS: readonly Coll[] = ["cals", "res", "avail", "events"];
const KIND = { cals: "calendar", res: "resource", avail: "availability", events: "event" } as const;

export const has = (o: object, k: string): boolean => Object.hasOwn(o, k);
function put(o: Record<string, unknown>, k: string, v: unknown): void {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}
const get = <T>(o: Record<string, T>, k: string): T | undefined => (has(o, k) ? o[k] : undefined);

/** Copy-on-write working state: collections are shallow-copied once, records are replaced, never mutated. */
class Work {
  readonly orig: State;
  readonly state: State;
  readonly before: { [C in Coll]: Map<string, Rec[C] | null> } = { cals: new Map(), events: new Map(), res: new Map(), avail: new Map() };
  readonly imports: ImportSummary[] = [];
  constructor(state: State) {
    this.orig = state;
    this.state = { ...state, cals: { ...state.cals }, events: { ...state.events }, res: { ...state.res }, avail: { ...state.avail } };
  }
  set<C extends Coll>(c: C, key: string, value: Rec[C] | null): void {
    const coll = this.state[c] as Record<string, Rec[C]>;
    const m = this.before[c] as Map<string, Rec[C] | null>;
    if (!m.has(key)) m.set(key, get(coll, key) ?? null);
    if (value === null) delete coll[key];
    else put(coll, key, value);
  }
}

const withIndex = (f: Failure, index: number): Failure => ({ ...f, details: { ...(f.details ?? {}), index } });
type Step = Outcome<true>;
const OK: Step = { ok: true, value: true };

function issues(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }) {
  return error.issues.slice(0, 8).map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
}

/** Everything apply() requires of a series it writes: schema, references, per-event guards, and that the times and rule evaluate. */
export function checkEvent(st: State, uid: string, ev: Event): Step {
  const guard = (limit: string, actual: number, max: number) =>
    failure("CalendarTooLarge", `event ${uid} has ${actual} ${limit}; the limit is ${max}`, { limit, actual, max, uid });
  if ((ev.exdate?.length ?? 0) > LIMITS.maxRdates) return guard("exdates", ev.exdate?.length ?? 0, LIMITS.maxRdates);
  if ((ev.rdate?.length ?? 0) > LIMITS.maxRdates) return guard("rdates", ev.rdate?.length ?? 0, LIMITS.maxRdates);
  const nOv = Object.keys(ev.ov ?? {}).length;
  if (nOv > LIMITS.maxOverridesPerEvent) return guard("overrides", nOv, LIMITS.maxOverridesPerEvent);
  const parsed = EventSchema.safeParse(ev);
  if (!parsed.success) return failure("InvalidEdit", `event ${uid} does not match the calendar schema`, { uid, issues: issues(parsed.error) });
  if (!has(st.cals, ev.cal)) return failure("UnknownCalendar", `no calendar ${ev.cal}`, { cal: ev.cal, uid });
  const resIds = [...(ev.res ?? []), ...Object.values(ev.ov ?? {}).flatMap((o) => o.res ?? [])];
  for (const r of resIds) if (!has(st.res, r)) return failure("UnknownResource", `no resource ${r}`, { resource: r, uid });
  const compiled = Series.compile(uid, ev, st.zone);
  if (!compiled.ok) return compiled;
  for (const inst of [ev, ...Object.values(ev.ov ?? {})] as (Event | Override)[]) {
    const start = parseTime(inst.start);
    if (!start.ok) return { ...start, details: { ...start.details, uid } };
    const spec: { end?: TimeValue; duration?: never } = {};
    if (inst.end !== undefined) {
      const end = parseTime(inst.end);
      if (!end.ok) return { ...end, details: { ...end.details, uid } };
      spec.end = end.value;
    }
    const e = eventEnd(start.value, spec, { zone: st.zone });
    if (!e.ok) return { ...e, details: { ...e.details, uid } };
  }
  return OK;
}

/** Apply a field patch: null removes, absent keeps; setting DTEND drops DURATION and vice versa. */
function patched<T extends Event | Override>(base: T, patch: EventPatch): T {
  const out = { ...base } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete out[k];
    else out[k] = v;
  }
  if (patch.end != null && patch.dur === undefined) delete out.dur;
  if (patch.dur != null && patch.end === undefined) delete out.end;
  return out as T;
}

const PROPAGATED = ["title", "loc", "desc", "status", "transp", "org", "att", "res", "cat", "x", "xp"] as const;
const INSTANCE_FIELDS = [...PROPAGATED, "seq"] as const;

const wallOfValue = (v: TimeValue): number => (v.kind === "date" ? v.day * SECONDS_PER_DAY : v.kind === "utc" ? v.instant : v.local);
const sameFrame = (v: TimeValue, start: TimeValue) => v.kind === start.kind && (v.kind !== "zoned" || v.zone === (start as { zone: string }).zone);

/**
 * Series-scope patch. When a recurring series' DTSTART moves, its RECURRENCE-IDs, EXDATEs and RDATEs move
 * with it (by the same wall-clock shift, rewritten in the new DTSTART form) so exceptions stay on their
 * instances; an override that was not moved moves too, a moved override keeps its own time. Changing
 * between all-day and timed drops the exceptions (K2). Other patched fields propagate into overrides
 * whose value equalled the old master value (K1).
 */
function seriesPatch(uid: string, ev: Event, patch: EventPatch, zone: string): Outcome<Event> {
  let next = patched(ev, patch);
  if (patch.start !== undefined && patch.start !== ev.start && isRecurring(ev) && (ev.ov || ev.exdate || ev.rdate)) {
    const r = rekey(uid, ev, next, zone);
    if (!r.ok) return r;
    next = r.value;
  }
  const fields = PROPAGATED.filter((f) => patch[f] !== undefined);
  if (fields.length && next.ov) {
    const ov: Record<string, Override> = {};
    for (const [k, o] of Object.entries(next.ov)) {
      let o2 = o;
      for (const f of fields) {
        if (canonicalJson(o[f]) !== canonicalJson(ev[f])) continue;
        o2 = { ...o2 };
        if (patch[f] === null) delete o2[f];
        else (o2 as Record<string, unknown>)[f] = patch[f];
      }
      put(ov, k, o2);
    }
    next.ov = ov;
  }
  return { ok: true, value: next };
}

function rekey(uid: string, old: Event, next: Event, zone: string): Outcome<Event> {
  const sOld = Series.compile(uid, old, zone);
  if (!sOld.ok) return sOld;
  const bare: Event = { ...next };
  delete bare.ov;
  delete bare.exdate;
  delete bare.rdate;
  const sNew = Series.compile(uid, bare, zone);
  if (!sNew.ok) return sNew;
  const a = sOld.value;
  const b = sNew.value;
  const out: Event = { ...next };
  if ((a.kind === "date") !== (b.kind === "date")) {
    delete out.ov;
    delete out.exdate;
    delete out.rdate;
    return { ok: true, value: out };
  }
  const oldStart = parseTime(old.start);
  if (!oldStart.ok) return oldStart;
  const delta = b.d.startWall - a.d.startWall;
  const map = (t: string): string => {
    const v = parseTime(t);
    if (!v.ok) return t;
    if (v.value.kind === "date" && a.kind !== "date") return formatTime({ kind: "date", day: v.value.day + Math.round(delta / SECONDS_PER_DAY) });
    const wall = sameFrame(v.value, oldStart.value) ? wallOfValue(v.value) : a.wallOf(a.d.keyOf(v.value));
    return b.text(wall + delta);
  };
  if (old.exdate) out.exdate = old.exdate.map(map);
  if (old.rdate) out.rdate = old.rdate.map((r): RdateValue => (typeof r === "string" ? map(r) : "end" in r ? { start: map(r.start), end: map(r.end) } : { start: map(r.start), dur: r.dur }));
  if (next.ov) {
    const ov: Record<string, Override> = {};
    for (const [k, o] of Object.entries(next.ov)) {
      const kv = parseTime(k);
      const sv = parseTime(o.start);
      const unmoved = kv.ok && sv.ok && (sv.value.kind === "date") === (a.kind === "date") && a.d.keyOf(kv.value) === a.d.keyOf(sv.value);
      let o2 = o;
      if (unmoved) {
        o2 = { ...o, start: map(o.start) };
        if (o.end !== undefined) o2.end = map(o.end);
      }
      put(ov, map(k), o2);
    }
    out.ov = ov;
  }
  return { ok: true, value: out };
}

/** A fresh override for an instance: the stored override, or the instance's own fields (from the master, or the THISANDFUTURE override that reshaped it). */
function baseOverride(ev: Event, loc: Located): Override {
  if (loc.ovKey !== undefined) return { ...(ev.ov as Record<string, Override>)[loc.ovKey] } as Override;
  const src: Event | Override = loc.inst.future !== undefined ? ((ev.ov as Record<string, Override>)[loc.inst.future] as Override) : ev;
  const o: Record<string, unknown> = { start: loc.inst.start };
  for (const f of INSTANCE_FIELDS) if (src[f] !== undefined) o[f] = src[f];
  if (src.dur !== undefined) o.dur = src.dur;
  else if (src.end !== undefined) o.end = loc.inst.end;
  return o as Override;
}

function withOverride(ev: Event, key: string, o: Override | null): Event {
  const ov: Record<string, Override> = {};
  for (const [k, v] of Object.entries(ev.ov ?? {})) if (k !== key) put(ov, k, v);
  if (o) put(ov, key, o);
  const next: Event = { ...ev };
  if (Object.keys(ov).length) next.ov = ov;
  else delete next.ov;
  return next;
}

function eventOf(w: Work, uid: string): Outcome<Event> {
  const ev = get(w.state.events, uid);
  return ev ? { ok: true, value: ev } : failure("UnknownEvent", `no event ${uid}`, { uid });
}

/** For a non-recurring event, an instance edit applies to the event itself when rid names its start. */
function singleMatches(uid: string, ev: Event, rid: string, zone: string): Step {
  const s = Series.compile(uid, ev, zone);
  if (!s.ok) return s;
  const k = parseTime(rid);
  if (!k.ok) return k;
  return s.value.d.keyOf(k.value) === s.value.d.startKey
    ? OK
    : failure("UnknownInstance", `${rid} is not an instance of ${uid}`, { uid, recurrenceId: rid });
}

function store(w: Work, uid: string, ev: Event | null): Step {
  if (ev) {
    const c = checkEvent(w.state, uid, ev);
    if (!c.ok) return c;
  }
  w.set("events", uid, ev);
  return OK;
}

function instancePatch(w: Work, uid: string, rid: string, patch: EventPatch | ((base: Override, loc: Located) => Outcome<EventPatch>)): Step {
  const ev = eventOf(w, uid);
  if (!ev.ok) return ev;
  const zone = w.state.zone;
  if (!isRecurring(ev.value)) {
    const m = singleMatches(uid, ev.value, rid, zone);
    if (!m.ok) return m;
    let p = patch;
    if (typeof p === "function") {
      const loc = locate(uid, ev.value, rid, zone);
      if (!loc.ok) return loc;
      const r = p(ev.value as unknown as Override, loc.value);
      if (!r.ok) return r;
      p = r.value;
    }
    return store(w, uid, patched(ev.value, p));
  }
  const loc = locate(uid, ev.value, rid, zone);
  if (!loc.ok) return loc;
  const base = baseOverride(ev.value, loc.value);
  let p = patch;
  if (typeof p === "function") {
    const r = p(base, loc.value);
    if (!r.ok) return r;
    p = r.value;
  }
  const key = loc.value.ovKey ?? loc.value.inst.recurrenceId;
  return store(w, uid, withOverride(ev.value, key, patched(base, p)));
}

function movePatch(start: string, end: string | undefined, zone: string) {
  return (base: Override, loc: Located): Outcome<EventPatch> => {
    if (end !== undefined) return { ok: true, value: { start, end, dur: null } };
    const sv = parseTime(start);
    if (!sv.ok) return sv;
    const is = parseTime(loc.inst.start);
    const ie = parseTime(loc.inst.end);
    if (!is.ok) return is;
    if (!ie.ok) return ie;
    if ((sv.value.kind === "date") !== (is.value.kind === "date"))
      return failure("InvalidTime", "moving between all-day and timed needs an end", { reason: "endRequired", start });
    if (base.dur !== undefined || base.end === undefined) return { ok: true, value: { start } };
    const d = difference(is.value, ie.value, { zone });
    if (!d.ok) return d;
    return { ok: true, value: { start, dur: formatDuration(d.value), end: null } };
  };
}

function tailUidFor(st: State, uid: string, rid: string): string {
  const base = uid + "_R" + (rid.split("@")[0] as string);
  if (!has(st.events, base)) return base;
  for (let n = 2; ; n++) if (!has(st.events, `${base}-${n}`)) return `${base}-${n}`;
}

function applyOne(w: Work, edit: Edit, inputs: { clockMs: number }): Step {
  const st = w.state;
  switch (edit.op) {
    case "addCalendar":
      if (has(st.cals, edit.id)) return failure("DuplicateId", `calendar ${edit.id} already exists`, { cal: edit.id });
      w.set("cals", edit.id, edit.calendar);
      return OK;
    case "addResource":
      if (has(st.res, edit.id)) return failure("DuplicateId", `resource ${edit.id} already exists`, { resource: edit.id });
      w.set("res", edit.id, edit.resource);
      return OK;
    case "createEvent":
      if (has(st.events, edit.uid)) return failure("DuplicateId", `event ${edit.uid} already exists`, { uid: edit.uid });
      return store(w, edit.uid, edit.event);
    case "deleteEvent": {
      const ev = eventOf(w, edit.uid);
      if (!ev.ok) return ev;
      w.set("events", edit.uid, null);
      return OK;
    }
    case "updateEvent": {
      const ev = eventOf(w, edit.uid);
      if (!ev.ok) return ev;
      const zone = st.zone;
      if (edit.scope === "instance") return instancePatch(w, edit.uid, edit.recurrenceId as string, edit.patch);
      if (edit.scope === "thisAndFollowing" && isRecurring(ev.value)) {
        const rid = edit.recurrenceId as string;
        const loc = locate(edit.uid, ev.value, rid, zone);
        if (!loc.ok) return loc;
        const s = Series.compile(edit.uid, ev.value, zone);
        if (!s.ok) return s;
        if (loc.value.key !== s.value.d.startKey) {
          const tailUid = tailUidFor(st, edit.uid, loc.value.inst.recurrenceId);
          const split = splitSeries(edit.uid, ev.value, loc.value.inst.recurrenceId, { evalZone: zone, tailUid });
          if (!split.ok) return split;
          const tail = seriesPatch(split.value.tailUid, split.value.tail, edit.patch, zone);
          if (!tail.ok) return tail;
          const head = store(w, edit.uid, split.value.head);
          if (!head.ok) return head;
          return store(w, split.value.tailUid, tail.value);
        }
      } else if (edit.scope === "thisAndFollowing") {
        const m = singleMatches(edit.uid, ev.value, edit.recurrenceId as string, zone);
        if (!m.ok) return m;
      }
      const next = seriesPatch(edit.uid, ev.value, edit.patch, zone);
      if (!next.ok) return next;
      return store(w, edit.uid, next.value);
    }
    case "moveInstance":
      return instancePatch(w, edit.uid, edit.recurrenceId, movePatch(edit.start, edit.end, st.zone));
    case "cancelInstance": {
      const ev = eventOf(w, edit.uid);
      if (!ev.ok) return ev;
      if (!isRecurring(ev.value))
        return failure("InvalidEdit", `${edit.uid} is not recurring; use deleteEvent, or updateEvent with status CANCELLED`, { uid: edit.uid, reason: "notRecurring" });
      const loc = locate(edit.uid, ev.value, edit.recurrenceId, st.zone);
      if (!loc.ok) return loc;
      let next: Event = { ...ev.value, exdate: [...(ev.value.exdate ?? []), loc.value.inst.recurrenceId] };
      const k = loc.value.ovKey;
      if (k !== undefined && (ev.value.ov as Record<string, Override>)[k]?.range !== "THISANDFUTURE") next = withOverride(next, k, null);
      return store(w, edit.uid, next);
    }
    case "setRecurrence": {
      const ev = eventOf(w, edit.uid);
      if (!ev.ok) return ev;
      const next: Event = { ...ev.value };
      if (edit.rrule === null) delete next.rrule;
      else next.rrule = edit.rrule;
      if (edit.rdate !== undefined) {
        if (edit.rdate.length) next.rdate = edit.rdate;
        else delete next.rdate;
      }
      if (edit.exdate !== undefined) {
        if (edit.exdate.length) next.exdate = edit.exdate;
        else delete next.exdate;
      }
      if (!isRecurring(next)) {
        delete next.ov;
        delete next.exdate;
        return store(w, edit.uid, next);
      }
      const c = checkEvent(st, edit.uid, next);
      if (!c.ok) return c;
      // Exceptions that no longer name an instance of the new rule are dropped (K3).
      if (next.ov) {
        const ov: Record<string, Override> = {};
        for (const [k, o] of Object.entries(next.ov)) {
          const cand = baseCandidate(edit.uid, next, k, st.zone);
          if (!cand.ok) return cand;
          if (cand.value) put(ov, k, o);
        }
        if (Object.keys(ov).length) next.ov = ov;
        else delete next.ov;
      }
      if (edit.exdate === undefined && next.exdate) {
        const start = parseTime(next.start);
        const kept: string[] = [];
        for (const x of next.exdate) {
          const v = parseTime(x);
          if (v.ok && start.ok && v.value.kind === "date" && start.value.kind !== "date") {
            kept.push(x);
            continue;
          }
          const cand = baseCandidate(edit.uid, next, x, st.zone);
          if (!cand.ok) return cand;
          if (cand.value) kept.push(x);
        }
        if (kept.length) next.exdate = kept;
        else delete next.exdate;
      }
      return store(w, edit.uid, next);
    }
    case "setAvailability": {
      if (edit.availability === null) {
        if (has(st.avail, edit.owner)) w.set("avail", edit.owner, null);
        return OK;
      }
      if (!CalAddress.safeParse(edit.owner).success && !has(st.res, edit.owner))
        return failure("UnknownResource", `availability owner ${edit.owner} is neither a calendar address nor a resource`, { owner: edit.owner });
      const a = edit.availability;
      if (canonicalZoneName(a.zone) === undefined) return failure("InvalidZone", `unknown zone ${a.zone}`, { zone: a.zone });
      for (const [i, win] of a.windows.entries())
        if (Number(win.from) >= Number(win.to)) return failure("InvalidTime", `window ${i} must end after it starts`, { reason: "window", window: i });
      for (const t of [a.start, a.end]) {
        if (t === undefined) continue;
        const v = parseTime(t);
        if (!v.ok) return v;
      }
      w.set("avail", edit.owner, a);
      return OK;
    }
    case "importIcs": {
      const imported = importIcs(st, edit, { clockMs: inputs.clockMs });
      if (!imported.ok) return imported;
      const next = imported.value.state;
      const r = imported.value.report;
      for (const uid of [...r.created, ...r.updated, ...r.deleted]) w.set("events", uid, get(next.events, uid) ?? null);
      w.set("cals", edit.cal, next.cals[edit.cal] as Calendar);
      for (const owner of r.availability) w.set("avail", owner, next.avail[owner] as Availability);
      w.imports.push(summary(edit.cal, r));
      return OK;
    }
    case "setCalendarZone": {
      const zone = canonicalZoneName(edit.zone);
      if (zone === undefined) return failure("InvalidZone", `unknown zone ${edit.zone}`, { zone: edit.zone });
      st.zone = zone;
      return OK;
    }
    case "migrate":
      if (edit.tzdb !== TZDB_VERSION) return failure("InvalidEdit", `this engine migrates to tzdb ${TZDB_VERSION}, not ${edit.tzdb}`, { reason: "tzdb", tzdb: edit.tzdb, current: TZDB_VERSION });
      if (typeof st.tzdb === "string" && compareTzdb(st.tzdb, TZDB_VERSION) > 0) return failure("EngineMismatch", `the calendar was written with tzdb ${st.tzdb}, newer than this engine's ${TZDB_VERSION}`, { reason: "newer", stored: { tzdb: st.tzdb }, current: { tzdb: TZDB_VERSION }, migrate: null });
      st.tzdb = edit.tzdb;
      return OK;
    case "restore": {
      if (edit.tzdb !== undefined) {
        if (compareTzdb(edit.tzdb, TZDB_VERSION) > 0) return failure("InvalidEdit", `tzdb ${edit.tzdb} is newer than this engine's ${TZDB_VERSION}`, { reason: "tzdb", tzdb: edit.tzdb, current: TZDB_VERSION });
        st.tzdb = edit.tzdb;
      }
      if (edit.zone !== undefined) {
        if (canonicalZoneName(edit.zone) === undefined) return failure("InvalidZone", `unknown zone ${edit.zone}`, { zone: edit.zone });
        st.zone = edit.zone;
      }
      for (const c of COLLS) {
        const section = edit[c] as Record<string, Rec[typeof c] | null> | undefined;
        if (section) for (const [k, v] of Object.entries(section)) w.set(c, k, v);
      }
      return OK;
    }
  }
}

function summary(cal: string, r: ImportReport): ImportSummary {
  return { cal, events: r.events, overrides: r.overrides, availability: r.availability, zones: r.zones, dropped: r.dropped, truncated: r.truncated, orphans: r.orphans, generatedUids: r.generatedUids };
}

export type EditResult = {
  state: State;
  changes: Change[];
  previous: Edit[];
  counts: Record<string, number>;
  truncated?: true;
};

/**
 * Apply validated edits in order, all-or-nothing. Returns the new state (the input is never modified),
 * the exact record-level changes, one restore edit as the inverse, and domain counts.
 */
export function applyEdits(state: State, edits: readonly Edit[], inputs: { clockMs: number }, diffLimit?: number): Outcome<EditResult> {
  const w = new Work(state);
  for (const [index, edit] of edits.entries()) {
    const r = applyOne(w, edit, inputs);
    if (!r.ok) return withIndex(r, index);
  }
  const st = w.state;
  const nEvents = Object.keys(st.events).length;
  if (nEvents > LIMITS.maxEvents && nEvents > Object.keys(state.events).length)
    return failure("CalendarTooLarge", `the edit would leave ${nEvents} events; the limit is ${LIMITS.maxEvents}`, { limit: "events", actual: nEvents, max: LIMITS.maxEvents });
  const changes: Change[] = [];
  const inverse: Extract<Edit, { op: "restore" }> = { op: "restore" };
  const counts = { changes: 0, eventsCreated: 0, eventsUpdated: 0, eventsDeleted: 0, calendars: 0, resources: 0, availability: 0, zone: 0, imports: w.imports.length };
  if (st.zone !== state.zone) {
    changes.push({ kind: "zone", from: state.zone, to: st.zone });
    inverse.zone = state.zone;
    counts.zone = 1;
  }
  if (st.tzdb !== state.tzdb) {
    changes.push({ kind: "engine", from: state.tzdb, to: st.tzdb, zones: zonesUsed(st) });
    inverse.tzdb = state.tzdb;
    (counts as Record<string, number>).engine = 1;
  }
  let grew = false;
  for (const c of COLLS) {
    const m = w.before[c] as Map<string, Rec[typeof c] | null>;
    const section: Record<string, Rec[typeof c] | null> = {};
    for (const key of [...m.keys()].sort()) {
      const before = m.get(key) ?? null;
      const after = get(st[c] as Record<string, Rec[typeof c]>, key) ?? null;
      if (canonicalJson(before) === canonicalJson(after)) continue;
      const change = before === null ? "created" : after === null ? "deleted" : "updated";
      if (change !== "deleted") grew = true;
      put(section, key, before);
      if (c === "events") {
        changes.push({ kind: "event", uid: key, change, after: after as Event | null, window: affectedWindow(key, before as Event | null, after as Event | null, state.zone, st.zone) });
        counts[change === "created" ? "eventsCreated" : change === "updated" ? "eventsUpdated" : "eventsDeleted"]++;
      } else {
        if (c === "cals") changes.push({ kind: "calendar", id: key, change, after: after as Calendar | null });
        else if (c === "res") changes.push({ kind: "resource", id: key, change, after: after as Resource | null });
        else changes.push({ kind: "availability", owner: key, change, after: after as Availability | null });
        counts[c === "cals" ? "calendars" : c === "res" ? "resources" : "availability"]++;
      }
    }
    if (Object.keys(section).length) (inverse as Record<string, unknown>)[c] = section;
  }
  if (grew || st.zone !== state.zone) {
    const bytes = canonicalBytes(st);
    if (bytes > LIMITS.maxStateBytes && bytes > canonicalBytes(state))
      return failure("CalendarTooLarge", `the edit would make the state ${bytes} bytes; the limit is ${LIMITS.maxStateBytes}`, { limit: "bytes", actual: bytes, max: LIMITS.maxStateBytes });
  }
  for (const s of w.imports) changes.push({ kind: "import", ...s });
  counts.changes = changes.length;
  const result: EditResult = { state: st, changes, previous: Object.keys(inverse).length > 1 ? [inverse] : [], counts };
  if (diffLimit !== undefined && changes.length > diffLimit) result.truncated = true;
  return { ok: true, value: result };
}

/**
 * The edits that turn one state into another: a single restore edit holding every record that differs
 * (null for records `to` lacks) and the zone. Empty when the states are equal. Brain's revertTo uses it
 * as the binding's transition(state, target).
 */
export function transitionEdits(from: State, to: State): Edit[] {
  const edit: Extract<Edit, { op: "restore" }> = { op: "restore" };
  if (from.zone !== to.zone) edit.zone = to.zone;
  if (from.tzdb !== to.tzdb) edit.tzdb = to.tzdb;
  for (const c of COLLS) {
    const a = from[c] as Record<string, unknown>;
    const b = to[c] as Record<string, unknown>;
    const section: Record<string, unknown> = {};
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const before = get(a, k) ?? null;
      const after = get(b, k) ?? null;
      if (canonicalJson(before) !== canonicalJson(after)) put(section, k, after);
    }
    if (Object.keys(section).length) (edit as Record<string, unknown>)[c] = section;
  }
  return Object.keys(edit).length > 1 ? [edit] : [];
}

/** Every zone a state's instants depend on: the calendar zone, availability zones and each zoned time in its events, sorted. */
export function zonesUsed(state: State): string[] {
  const zones = new Set<string>([state.zone]);
  for (const a of Object.values(state.avail)) zones.add(a.zone);
  const visit = (v: unknown): void => {
    if (typeof v === "string") {
      const at = v.indexOf("@");
      if (at > 0 && /^\d{8}T\d{6}@/.test(v)) zones.add(v.slice(at + 1));
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v !== null && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        visit(k);
        visit(x);
      }
  };
  for (const e of Object.values(state.events)) visit(e);
  return [...zones].sort();
}
