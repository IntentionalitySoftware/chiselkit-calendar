import { canonicalBytes, utf8Length, canonicalJson } from "./canonical.ts";
import { ENGINE } from "./engine.ts";
import { failure, type Outcome } from "./errors.ts";
import { formatRrule } from "./ics/export.ts";
import { baseCandidate, isRecurring, keyOf, locate } from "./instances.ts";
import { LIMITS } from "./limits.ts";
import { expand } from "./recur/expand.ts";
import { ExpansionError } from "./recur/rule.ts";
import { Series, type Instance } from "./recur/series.ts";
import { CalAddress, CalTime, Uid, type Event, type Override, type State } from "./schema.ts";
import { SECONDS_PER_DAY } from "./time/civil.ts";
import { formatTime, parseTime } from "./time/value.ts";
import { getZone } from "./time/zone.ts";
import { canonicalZoneName } from "./tz/table.ts";
import { z } from "zod";

type J = null | boolean | number | string | J[] | { [k: string]: J };
const has = (o: object, k: string) => Object.hasOwn(o, k);
const utc = (s: number) => formatTime({ kind: "utc", instant: Math.floor(s) });
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------------------------- describe

const short = (t: string | undefined, n = 80) => (t === undefined ? undefined : t.length > n ? t.slice(0, n - 1) + "…" : t);

/**
 * A compact map of the calendar for agents, at most budget UTF-8 bytes of canonical JSON: totals and size
 * against the limits first, then calendars, resources, availability owners and series (sorted by start,
 * then UID), each list cut where the budget runs out (truncated: true, omitted counts).
 */
export function describe(state: State, budget: number): Outcome<J> {
  if (!Number.isSafeInteger(budget) || budget <= 0) return failure("InvalidQuery", "budget must be a positive integer", { budget });
  const events = Object.entries(state.events);
  let overrides = 0;
  let recurring = 0;
  for (const [, e] of events) {
    overrides += Object.keys(e.ov ?? {}).length;
    if (isRecurring(e)) recurring++;
  }
  const perCal: Record<string, number> = {};
  for (const [, e] of events) perCal[e.cal] = (perCal[e.cal] ?? 0) + 1;
  const people = new Map<string, number>();
  for (const [, e] of events) {
    const seen = new Set<string>();
    const owner = state.cals[e.cal]?.owner;
    for (const src of [e, ...Object.values(e.ov ?? {})]) for (const a of [src.org, ...(src.att ?? []).map((x) => x.addr)]) if (a !== undefined) seen.add(a.toLowerCase());
    if (owner !== undefined) seen.add(owner.toLowerCase());
    for (const a of seen) people.set(a, (people.get(a) ?? 0) + 1);
  }
  const core: { [k: string]: J } = {
    engine: ENGINE.version,
    zone: state.zone,
    reads: ["expand", "freeBusy", "findSlots", "exportIcs", "businessTime"],
    counts: { calendars: Object.keys(state.cals).length, events: events.length, recurring, overrides, resources: Object.keys(state.res).length, availability: Object.keys(state.avail).length },
    size: { bytes: canonicalBytes(state), maxBytes: LIMITS.maxStateBytes, events: events.length, maxEvents: LIMITS.maxEvents },
  };
  const min = utf8Length(canonicalJson(core));
  if (min > budget) return failure("BudgetTooSmall", `describe needs at least ${min} bytes`, { budget, min });
  const lists: [string, J[]][] = [
    ["calendars", Object.keys(state.cals).sort(cmp).map((id) => clean({ id, name: short(state.cals[id]?.name), owner: state.cals[id]?.owner, events: perCal[id] ?? 0 }))],
    ["resources", Object.keys(state.res).sort(cmp).map((id) => clean({ id, name: short(state.res[id]?.name), kind: state.res[id]?.kind, capacity: state.res[id]?.capacity }))],
    ["participants", [...people.keys()].sort(cmp).map((addr) => ({ addr, events: people.get(addr) as number }))],
    ["availability", Object.keys(state.avail).sort(cmp).map((owner) => clean({ owner, zone: state.avail[owner]?.zone, windows: state.avail[owner]?.windows.length }))],
    [
      "events",
      events
        .map(([uid, e]) => ({ uid, e, at: startInstant(uid, e, state.zone) }))
        .sort((a, b) => a.at - b.at || cmp(a.uid, b.uid))
        .map(({ uid, e }) => clean({ uid, cal: e.cal, title: short(e.title), start: e.start, rrule: e.rrule ? formatRrule(e.rrule) : undefined, rdates: e.rdate?.length, exdates: e.exdate?.length, overrides: e.ov ? Object.keys(e.ov).length : undefined, status: e.status })),
    ],
  ];
  const out: { [k: string]: J } = { ...core };
  let size = min;
  const omitted: Record<string, number> = {};
  for (const [name, items] of lists) {
    const kept: J[] = [];
    // "name":[] plus a comma
    let add = utf8Length(JSON.stringify(name)) + 4;
    if (size + add + 40 > budget) {
      if (items.length) omitted[name] = items.length;
      continue;
    }
    for (const item of items) {
      const n = utf8Length(canonicalJson(item)) + (kept.length ? 1 : 0);
      if (size + add + n + 40 > budget) break;
      kept.push(item);
      add += n;
    }
    out[name] = kept;
    size += add;
    if (kept.length < items.length) omitted[name] = items.length - kept.length;
  }
  if (Object.keys(omitted).length) {
    out.truncated = true;
    out.omitted = omitted;
  }
  // The 40-byte reserve covers truncated/omitted; trim if a rare overshoot remains.
  while (utf8Length(canonicalJson(out)) > budget) {
    const name = ["events", "availability", "participants", "resources", "calendars"].find((n) => Array.isArray(out[n]) && (out[n] as J[]).length);
    if (!name) {
      for (const n of ["events", "availability", "participants", "resources", "calendars", "omitted"]) delete out[n];
      out.truncated = true;
      break;
    }
    (out[name] as J[]).pop();
    omitted[name] = (omitted[name] ?? 0) + 1;
    out.truncated = true;
    out.omitted = omitted;
  }
  return { ok: true, value: out };
}

function clean(o: Record<string, J | undefined>): { [k: string]: J } {
  const out: { [k: string]: J } = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out;
}

function startInstant(uid: string, e: Event, zone: string): number {
  const s = Series.compile(uid, e, zone);
  return s.ok ? s.value.instantOf(s.value.d.startKey) : Infinity;
}

// ------------------------------------------------------------------------------------------------- trace

export const TraceQuery = z.object({ uid: Uid, recurrenceId: CalTime }).strict();

/**
 * Why an instance exists (or not), from M2's provenance: DTSTART, the n-th RRULE instance (with the rule
 * text), an RDATE (index and value), a RECURRENCE-ID override, and any THISANDFUTURE override that
 * reshaped it. A missing instance names the reason: EXDATE, a nonexistent local time (D1), or not
 * generated by the series.
 */
export function trace(state: State, query: unknown): Outcome<J> {
  const q = TraceQuery.safeParse(query);
  if (!q.success) return failure("InvalidQuery", "trace expects { uid, recurrenceId }", { issues: q.error.issues.slice(0, 4).map((i) => i.message) });
  const { uid, recurrenceId } = q.data;
  const e = has(state.events, uid) ? state.events[uid] : undefined;
  if (!e) return failure("UnknownEvent", `no event ${uid}`, { uid });
  const loc = locate(uid, e, recurrenceId, state.zone);
  if (loc.ok) {
    const i = loc.value.inst;
    const src = i.source;
    const why: { [k: string]: J } =
      src.kind === "single"
        ? { kind: "single", detail: "the event's DTSTART (not recurring)" }
        : src.kind === "rrule"
          ? src.n === 0
            ? { kind: "dtstart", detail: "DTSTART is always the first instance (RFC 5545 §3.8.5.3)", rrule: e.rrule ? formatRrule(e.rrule) : null }
            : { kind: "rrule", n: src.n, rrule: e.rrule ? formatRrule(e.rrule) : null, detail: `instance ${src.n} of the rule (DTSTART is 0), counted as COUNT counts` }
          : src.kind === "rdate"
            ? { kind: "rdate", index: src.index, value: e.rdate?.[src.index] as J }
            : { kind: "override", key: src.key, range: e.ov?.[src.key]?.range ?? null, generatedBy: generator(uid, e, recurrenceId, state.zone) };
    const out: { [k: string]: J } = { uid, recurrenceId: i.recurrenceId, exists: true, start: i.start, end: i.end, from: utc(i.from), to: utc(i.to), source: why };
    if (i.future !== undefined) out.reshapedBy = { key: i.future, detail: "a RANGE=THISANDFUTURE override moved or resized this instance" };
    return { ok: true, value: out };
  }
  if (loc.code !== "UnknownInstance") return loc;
  const base: { [k: string]: J } = { uid, recurrenceId, exists: false };
  const cand = baseCandidate(uid, e, recurrenceId, state.zone);
  if (!cand.ok) return cand;
  if (cand.value) {
    const s = Series.compile(uid, e, state.zone);
    if (!s.ok) return s;
    const k = keyOf(s.value, recurrenceId);
    const index = (e.exdate ?? []).findIndex((x) => {
      const v = parseTime(x);
      if (!v.ok || !k.ok) return false;
      if (v.value.kind === "date" && s.value.kind !== "date") return Math.floor(s.value.wallOf(k.value) / SECONDS_PER_DAY) === v.value.day;
      return s.value.d.keyOf(v.value) === k.value;
    });
    return { ok: true, value: { ...base, reason: "exdate", exdate: index, value: index >= 0 ? (e.exdate?.[index] as string) : null } };
  }
  const v = parseTime(recurrenceId);
  if (v.ok && v.value.kind === "zoned" && e.rrule) {
    const z = getZone(v.value.zone);
    if (z && z.classify(v.value.local).class === "gap")
      return { ok: true, value: { ...base, reason: "nonexistentLocalTime", detail: "the local time falls in a DST gap; RRULE instances there are skipped (deviation D1)" } };
  }
  return { ok: true, value: { ...base, reason: "notGenerated", detail: isRecurring(e) ? "the rule, RDATEs and DTSTART do not produce this time (or COUNT/UNTIL ended the series)" : "the event is not recurring and starts at another time" } };
}

function generator(uid: string, e: Event, rid: string, zone: string): J {
  const bare: Event = { ...e };
  delete bare.ov;
  delete bare.exdate;
  const l = locate(uid, bare, rid, zone);
  if (!l.ok) return null;
  const s = l.value.inst.source;
  return s.kind === "rrule" ? { kind: s.n === 0 ? "dtstart" : "rrule", n: s.n } : s.kind === "rdate" ? { kind: "rdate", index: s.index } : { kind: s.kind };
}

// ------------------------------------------------------------------------------------------ verifyIntegrity

export type Issue = { code: string; uid?: string; [k: string]: J | undefined };
const MAX_ISSUES = 100;
const MAX_PAIRS = 100;
/** Resource double-booking horizon, each side of the anchor (see verifyIntegrity). */
export const CONFLICT_HORIZON_DAYS = 366;

const timeClass = (t: string): "date" | "floating" | "timed" | null => {
  const v = parseTime(t);
  if (!v.ok) return null;
  return v.value.kind === "date" ? "date" : v.value.kind === "floating" ? "floating" : "timed";
};
const zoneOf = (t: string): string | undefined => {
  const at = t.indexOf("@");
  return at < 0 ? undefined : t.slice(at + 1);
};

/**
 * Structural invariants plus a resource double-booking report. valid is false only for structural issues
 * (an override that names no instance of its master, an orphan RECURRENCE-ID, EXDATE/RDATE types that do
 * not match DTSTART, unknown zones, dangling calendar/resource references, series that do not evaluate,
 * limits exceeded). Double bookings are reported, not invalid. There is no clock: the double-booking
 * horizon is anchored on the data, at the latest start of any resource-booking series, override or RDATE,
 * and runs CONFLICT_HORIZON_DAYS before and after that day (UTC).
 */
export function verifyIntegrity(state: State): J {
  const out: Issue[] = [];
  let total = 0;
  const issue = (i: Issue) => {
    total++;
    if (out.length < MAX_ISSUES) out.push(i);
  };
  if (!canonicalZoneName(state.zone)) issue({ code: "unknownZone", where: "calendar", zone: state.zone });
  for (const owner of Object.keys(state.avail).sort(cmp)) {
    const a = state.avail[owner];
    if (a && !canonicalZoneName(a.zone)) issue({ code: "unknownZone", where: "availability", owner, zone: a.zone });
    if (!CalAddress.safeParse(owner).success && !has(state.res, owner)) issue({ code: "danglingAvailabilityOwner", owner });
  }
  const booking: [string, Series][] = [];
  for (const uid of Object.keys(state.events).sort(cmp)) {
    const e = state.events[uid] as Event;
    if (!has(state.cals, e.cal)) issue({ code: "danglingCalendar", uid, cal: e.cal });
    const parts: (Event | Override)[] = [e, ...Object.values(e.ov ?? {})];
    for (const r of new Set(parts.flatMap((p) => p.res ?? []))) if (!has(state.res, r)) issue({ code: "danglingResource", uid, resource: r });
    const times = [e.start, e.end, ...(e.exdate ?? []), ...(e.rdate ?? []).flatMap((r) => (typeof r === "string" ? [r] : "end" in r ? [r.start, r.end] : [r.start])), ...Object.keys(e.ov ?? {}), ...Object.values(e.ov ?? {}).flatMap((o) => [o.start, o.end])];
    const zones = new Set<string>();
    for (const t of times) {
      const z = t === undefined ? undefined : zoneOf(t);
      if (z !== undefined && !canonicalZoneName(z)) zones.add(z);
    }
    for (const z of zones) issue({ code: "unknownZone", where: "event", uid, zone: z });
    const sc = timeClass(e.start);
    const mismatch = (kind: string, values: string[]) => {
      for (const v of values) {
        const c = timeClass(v);
        if (c && sc && c !== sc && !(c === "timed" && sc === "timed")) issue({ code: kind, uid, value: v, dtstart: e.start });
      }
    };
    mismatch("exdateTypeMismatch", e.exdate ?? []);
    mismatch("rdateTypeMismatch", (e.rdate ?? []).map((r) => (typeof r === "string" ? r : r.start)));
    for (const x of e.x ?? []) if (/^RECURRENCE-ID[;:]/i.test(x)) issue({ code: "orphanOverride", uid, detail: "an imported RECURRENCE-ID whose master was not in the file" });
    if (zones.size) continue;
    const s = Series.compile(uid, e, state.zone);
    if (!s.ok) {
      issue({ code: "invalidSeries", uid, error: s.code, message: s.message });
      continue;
    }
    if (e.ov && isRecurring(e)) {
      for (const k of Object.keys(e.ov)) {
        const c = baseCandidate(uid, e, k, state.zone);
        if (c.ok && !c.value) issue({ code: "overrideWithoutMaster", uid, recurrenceId: k });
      }
    } else if (e.ov) for (const k of Object.keys(e.ov)) if (k !== e.start) issue({ code: "overrideWithoutMaster", uid, recurrenceId: k });
    if (parts.some((p) => p.res?.length)) booking.push([uid, s.value]);
  }
  const events = Object.keys(state.events).length;
  const bytes = canonicalBytes(state);
  if (events > LIMITS.maxEvents) issue({ code: "tooManyEvents", actual: events, max: LIMITS.maxEvents });
  if (bytes > LIMITS.maxStateBytes) issue({ code: "stateTooLarge", actual: bytes, max: LIMITS.maxStateBytes });
  return {
    valid: total === 0,
    issueCount: total,
    issues: out as J[],
    ...(total > out.length ? { issuesTruncated: true } : {}),
    limits: { events: { actual: events, max: LIMITS.maxEvents }, bytes: { actual: bytes, max: LIMITS.maxStateBytes } },
    resourceConflicts: conflicts(state, booking),
  };
}

function conflicts(state: State, booking: [string, Series][]): J {
  if (!booking.length) return { horizon: null, count: 0, pairs: [] };
  let anchor = -Infinity;
  for (const [, s] of booking) {
    anchor = Math.max(anchor, s.instantOf(s.d.startKey));
    for (const r of s.d.rdates) anchor = Math.max(anchor, s.instantOf(r.key));
    for (const o of s.d.overrides) anchor = Math.max(anchor, o.from);
  }
  const day = Math.floor(anchor / SECONDS_PER_DAY) * SECONDS_PER_DAY;
  const from = day - CONFLICT_HORIZON_DAYS * SECONDS_PER_DAY;
  const to = day + (CONFLICT_HORIZON_DAYS + 1) * SECONDS_PER_DAY;
  const events: Record<string, Event> = {};
  for (const [uid] of booking) events[uid] = state.events[uid] as Event;
  const found = bookings(state, events, from, to);
  return { horizon: { from: utc(from), to: utc(to), anchor: utc(anchor) }, ...doubleBookings(found.byResource), ...(found.truncated ? { truncated: true } : {}) };
}

type Booked = { inst: Instance; res: string[] };

/** Instances in [from, to) that book resources and are not CANCELLED, grouped by resource. */
export function bookings(state: State, events: Record<string, Event>, from: number, to: number): { byResource: Map<string, Instance[]>; truncated: boolean } {
  const byResource = new Map<string, Instance[]>();
  let truncated = false;
  const e = expand(events, { from, to }, state.zone);
  if (!e.ok) return { byResource, truncated: true };
  try {
    for (const inst of e.value) {
      const b = booked(events[inst.uid] as Event, inst);
      if (!b) continue;
      for (const r of b.res) {
        let list = byResource.get(r);
        if (!list) byResource.set(r, (list = []));
        list.push(inst);
      }
    }
  } catch (err) {
    if (!(err instanceof ExpansionError)) throw err;
    truncated = true;
  }
  return { byResource, truncated };
}

function booked(e: Event, inst: Instance): Booked | null {
  const src: Event | Override = inst.source.kind === "override" ? ((e.ov as Record<string, Override>)[inst.source.key] as Override) : e;
  if (src.status === "CANCELLED" || !src.res?.length) return null;
  return { inst, res: src.res };
}

export function doubleBookings(byResource: Map<string, Instance[]>): { count: number; pairs: J[]; pairsTruncated?: true } {
  const pairs: J[] = [];
  let count = 0;
  const brief = (i: Instance): J => ({ uid: i.uid, recurrenceId: i.recurrenceId, from: utc(i.from), to: utc(i.to) });
  for (const r of [...byResource.keys()].sort(cmp)) {
    const list = (byResource.get(r) as Instance[]).filter((i) => i.to > i.from);
    const active: Instance[] = [];
    for (const i of list) {
      for (let k = active.length - 1; k >= 0; k--) if ((active[k] as Instance).to <= i.from) active.splice(k, 1);
      for (const a of active) {
        count++;
        if (pairs.length < MAX_PAIRS) pairs.push({ resource: r, a: brief(a), b: brief(i) });
      }
      active.push(i);
    }
  }
  return count > pairs.length ? { count, pairs, pairsTruncated: true } : { count, pairs };
}
