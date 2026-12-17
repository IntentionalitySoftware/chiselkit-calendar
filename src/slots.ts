import { failure, type Outcome } from "./errors.ts";
import { computeBusy, type Busy, type ExternalBusy } from "./freebusy.ts";
import { LIMITS } from "./limits.ts";
import type { Availability, State } from "./schema.ts";
import { availableSpans, covered, gridInstants, hhmm, merge, overlapsAny, weeklySpans, type Span, type WeeklyRange } from "./spans.ts";
import { SECONDS_PER_DAY } from "./time/civil.ts";
import { parseDuration } from "./time/duration.ts";
import { formatTime } from "./time/value.ts";
import { getZone, type Zone } from "./time/zone.ts";

type J = null | boolean | number | string | J[] | { [k: string]: J };

/** A findSlots request after window and bound resolution (src/read.ts parses and resolves the query). */
export type SlotRequest = {
  from: number;
  to: number;
  zone: string;
  duration: string;
  required: string[];
  optional: string[];
  resources: (string | { anyOf: string[] })[];
  bufferBefore?: string;
  bufferAfter?: string;
  step?: string;
  earliest?: string;
  latest?: string;
  preferred: ({ weekly: WeeklyRange & { zone?: string } } | { from: number; to: number })[];
  maxResults?: number;
  tentative?: "busy" | "free";
  external: ExternalBusy[];
};

const lower = (s: string) => s.toLowerCase();
const utc = (s: number) => formatTime({ kind: "utc", instant: s });
const local = (z: Zone, s: number) => formatTime({ kind: "zoned", local: z.toLocal(s), zone: z.name });
const invalid = (reason: string, message: string, details: Record<string, unknown> = {}) => failure("InvalidQuery", message, { reason, ...details });
const tooLarge = (limit: string, actual: number, bound: Record<string, number>) => failure("QueryTooLarge", `findSlots ${limit} ${actual} is over the limit`, { read: "findSlots", limit, actual, ...bound });

/** Seconds of a non-negative duration; weeks and days count as 86,400 s (a slot length is elapsed time). */
function seconds(text: string | undefined, name: string, fallback: number): Outcome<number> {
  if (text === undefined) return { ok: true, value: fallback };
  const d = parseDuration(text);
  if (!d) return invalid("duration", `${name} is not a valid duration`, { field: name, value: text });
  const s = d.sign * ((d.weeks * 7 + d.days) * SECONDS_PER_DAY + d.seconds);
  if (s < 0) return invalid("negativeDuration", `${name} must not be negative`, { field: name, value: text });
  return { ok: true, value: s };
}

/** The availability record of an owner: exact key, else (calendar addresses) a case-insensitive match. */
export function availabilityOf(state: State, who: string): Availability | undefined {
  const exact = state.avail[who];
  if (exact || Object.hasOwn(state.res, who)) return exact;
  const key = Object.keys(state.avail).filter((k) => lower(k) === lower(who)).sort()[0];
  return key === undefined ? undefined : state.avail[key];
}

type Party = { who: string; block: Span[]; busy: Span[]; tentative: Span[]; avail: Span[] };
type Verdict = "free" | "busy" | "tentative" | "unavailable";

/**
 * Candidate meeting times for the request, ranked. A candidate start is on the step grid (whole steps
 * after local midnight in the evaluation zone), inside the search window, and inside the daily bounds.
 * It is returned when every required participant and resource is free over [start - bufferBefore,
 * end + bufferAfter) (busy and, unless tentative is "free", tentative time count) and available over
 * [start, end), and every resource pool can supply a distinct free member. Ranking: most optional
 * participants free, then inside a preferred range, then earliest, then resource ids (a stable total order).
 */
export function findSlots(state: State, q: SlotRequest): Outcome<J> {
  const z = getZone(q.zone);
  if (!z) return failure("InvalidZone", `unknown zone ${q.zone}`, { zone: q.zone });
  const dur = seconds(q.duration, "duration", 0);
  if (!dur.ok) return dur;
  const before = seconds(q.bufferBefore, "bufferBefore", 0);
  if (!before.ok) return before;
  const after = seconds(q.bufferAfter, "bufferAfter", 0);
  if (!after.ok) return after;
  const stepS = seconds(q.step, "step", LIMITS.defaultSlotStepSeconds);
  if (!stepS.ok) return stepS;
  const step = stepS.value;
  const D = dur.value;

  const specific = q.resources.filter((r): r is string => typeof r === "string");
  const pools = q.resources.filter((r): r is { anyOf: string[] } => typeof r !== "string").map((p) => [...new Set(p.anyOf)]);
  const people = [...q.required, ...q.optional];
  const resIds = [...new Set([...specific, ...pools.flat()])];
  const participants = new Set([...people.map((w) => (Object.hasOwn(state.res, w) ? w : lower(w))), ...resIds]).size;

  if (participants > LIMITS.maxQueryParticipants) return tooLarge("participants", participants, { max: LIMITS.maxQueryParticipants });
  const days = (q.to - q.from) / SECONDS_PER_DAY;
  if (days > LIMITS.maxSlotWindowDays) return tooLarge("window", Math.ceil(days), { max: LIMITS.maxSlotWindowDays });
  const maxResults = q.maxResults ?? LIMITS.defaultSlotResults;
  if (maxResults > LIMITS.maxSlotResults) return tooLarge("results", maxResults, { max: LIMITS.maxSlotResults });
  if (step < LIMITS.minSlotStepSeconds) return tooLarge("step", step, { min: LIMITS.minSlotStepSeconds });
  if (q.external.length > LIMITS.maxExternalIntervals) return tooLarge("external", q.external.length, { max: LIMITS.maxExternalIntervals });

  if (!people.length && !q.resources.length) return invalid("noParticipants", "findSlots needs at least one participant or resource");
  const seen = new Set<string>();
  for (const w of [...people.map((p) => (Object.hasOwn(state.res, p) ? p : lower(p))), ...specific]) {
    if (seen.has(w)) return invalid("duplicateParticipant", `${w} is listed more than once`, { who: w });
    seen.add(w);
  }
  for (const id of resIds) if (!Object.hasOwn(state.res, id)) return failure("UnknownResource", `unknown resource ${id}`, { id });
  for (const [i, p] of pools.entries()) if (p.every((id) => seen.has(id))) return invalid("emptyPool", `every member of pool ${i} is also requested by name`, { pool: i });
  if (D <= 0) return invalid("durationNotPositive", "duration must be positive", { duration: q.duration });
  if (step % 60 !== 0 || step > SECONDS_PER_DAY) return invalid("step", "step must be whole minutes, at most one day", { step: q.step ?? null });
  if (D > q.to - q.from) return invalid("durationExceedsWindow", "the duration is longer than the search window", { duration: D, window: q.to - q.from });
  if (before.value > SECONDS_PER_DAY || after.value > SECONDS_PER_DAY) return invalid("buffer", "buffers are at most one day");
  if (q.earliest !== undefined || q.latest !== undefined) {
    const lo = hhmm(q.earliest ?? "0000");
    const hi = hhmm(q.latest ?? "2400");
    if (hi <= lo) return invalid("emptyBounds", "latest must be after earliest", { earliest: q.earliest ?? "0000", latest: q.latest ?? "2400" });
    if (hi - lo < D && !(lo === 0 && hi === SECONDS_PER_DAY)) return invalid("durationExceedsBounds", "the duration does not fit between earliest and latest", { duration: D, earliest: q.earliest ?? "0000", latest: q.latest ?? "2400" });
  }
  for (const p of q.preferred) if ("weekly" in p && p.weekly.zone !== undefined && !getZone(p.weekly.zone)) return failure("InvalidZone", `unknown zone ${p.weekly.zone}`, { zone: p.weekly.zone });

  const { from, to } = q;
  const pad0 = from - before.value;
  const pad1 = to + after.value;
  const whoList = [...new Set([...people, ...resIds])];
  const busy = computeBusy(state, whoList, pad0, pad1, z.name, q.external);
  if (!busy.ok) return busy;
  const parties = new Map<string, Party>();
  for (const b of busy.value as Busy[]) {
    const a = availabilityOf(state, b.who);
    const av = availableSpans(a, a ? getZone(a.zone) : undefined, from, to);
    if (!av.ok) return av;
    const block = q.tentative === "free" ? b.busy : merge([...b.busy, ...b.tentative]);
    parties.set(b.who, { who: b.who, block, busy: b.busy, tentative: b.tentative, avail: av.value });
  }
  const bounds = q.earliest !== undefined || q.latest !== undefined ? weeklySpans(z, [{ from: q.earliest ?? "0000", to: q.latest ?? "2400" }], from, to) : null;
  const preferred = merge(
    q.preferred.flatMap((p): Span[] => {
      if (!("weekly" in p)) return [[Math.max(from, p.from), Math.min(to, p.to)]];
      return weeklySpans(p.weekly.zone !== undefined ? (getZone(p.weekly.zone) as Zone) : z, [p.weekly], from, to);
    }),
  );

  const verdict = (p: Party, s: number, e: number): Verdict => {
    if (overlapsAny(p.block, s - before.value, e + after.value)) return overlapsAny(p.busy, s - before.value, e + after.value) ? "busy" : "tentative";
    return covered(p.avail, s, e) ? "free" : "unavailable";
  };
  const hard = [...q.required, ...specific];
  const blocked: Record<string, { busy: number; tentative: number; unavailable: number }> = {};
  for (const w of hard) blocked[w] = { busy: 0, tentative: 0, unavailable: 0 };
  let candidates = 0;
  let outsideBounds = 0;
  let noResource = 0;
  type Hit = { s: number; e: number; optFree: string[]; optBusy: { who: string; reason: Verdict }[]; res: { id: string; pool: number | null }[]; pref: boolean };
  const hits: Hit[] = [];

  for (const s of gridInstants(z, step, from, to)) {
    const e = s + D;
    if (e > to) break;
    candidates++;
    if (bounds && !covered(bounds, s, e)) {
      outsideBounds++;
      continue;
    }
    let ok = true;
    for (const w of hard) {
      const v = verdict(parties.get(w) as Party, s, e);
      if (v !== "free") {
        ok = false;
        const r = blocked[w] as Record<string, number>;
        r[v] = (r[v] ?? 0) + 1;
      }
    }
    if (!ok) continue;
    const memo = new Map<string, boolean>();
    const free = (id: string) => {
      let f = memo.get(id);
      if (f === undefined) memo.set(id, (f = verdict(parties.get(id) as Party, s, e) === "free"));
      return f;
    };
    const picked = assign(pools, seen, free);
    if (!picked) {
      noResource++;
      continue;
    }
    const optFree: string[] = [];
    const optBusy: { who: string; reason: Verdict }[] = [];
    for (const w of q.optional) {
      const v = verdict(parties.get(w) as Party, s, e);
      if (v === "free") optFree.push(w);
      else optBusy.push({ who: w, reason: v });
    }
    hits.push({ s, e, optFree, optBusy, res: [...specific.map((id) => ({ id, pool: null })), ...picked.map((id, i) => ({ id, pool: i }))], pref: preferred.length > 0 && covered(preferred, s, e) });
  }
  const resKey = (h: Hit) => h.res.map((r) => r.id).join("\u0000");
  hits.sort((a, b) => b.optFree.length - a.optFree.length || Number(b.pref) - Number(a.pref) || a.s - b.s || (resKey(a) < resKey(b) ? -1 : resKey(a) > resKey(b) ? 1 : 0));
  const results: J[] = hits.slice(0, maxResults).map((h, i) => ({
    rank: i + 1,
    start: utc(h.s),
    end: utc(h.e),
    local: { start: local(z, h.s), end: local(z, h.e) },
    required: q.required,
    optional: { free: h.optFree, busy: h.optBusy },
    resources: h.res,
    preferred: h.pref,
  }));
  return {
    ok: true,
    value: {
      window: { from: utc(from), to: utc(to) },
      zone: z.name,
      duration: D,
      step,
      buffers: { before: before.value, after: after.value },
      count: results.length,
      matched: hits.length,
      results,
      searched: { candidates, outsideBounds, noResource, blocked: hard.map((w) => ({ who: w, ...(blocked[w] as Record<string, number>) })) },
    },
  };
}

/**
 * The first assignment of distinct free members to the pools, in pool order then member order: pool i
 * takes its earliest-listed member that still leaves a complete assignment for the later pools
 * (checked by bipartite matching, so the search is polynomial). Members in taken are not available.
 */
function assign(pools: string[][], taken: ReadonlySet<string>, free: (id: string) => boolean): string[] | null {
  if (!pools.length) return [];
  const usable = pools.map((p) => p.filter((id) => !taken.has(id) && free(id)));
  const fixed: string[] = [];
  const used = new Set<string>();
  for (let i = 0; i < usable.length; i++) {
    let chosen: string | undefined;
    for (const id of usable[i] as string[]) {
      if (used.has(id)) continue;
      used.add(id);
      if (matchable(usable.slice(i + 1), used)) {
        chosen = id;
        break;
      }
      used.delete(id);
    }
    if (chosen === undefined) return null;
    fixed.push(chosen);
  }
  return fixed;
}

/** Whether every pool can take a distinct member not in used (Kuhn's augmenting paths). */
function matchable(pools: string[][], used: ReadonlySet<string>): boolean {
  const owner = new Map<string, number>();
  const tryPool = (i: number, visited: Set<string>): boolean => {
    for (const id of pools[i] as string[]) {
      if (used.has(id) || visited.has(id)) continue;
      visited.add(id);
      const o = owner.get(id);
      if (o === undefined || tryPool(o, visited)) {
        owner.set(id, i);
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < pools.length; i++) if (!tryPool(i, new Set())) return false;
  return true;
}
