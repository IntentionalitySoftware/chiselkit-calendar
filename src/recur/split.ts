import { failure, type Outcome } from "../errors.ts";
import { LIMITS } from "../limits.ts";
import type { Event, Override, RdateValue } from "../schema.ts";
import { SECONDS_PER_DAY } from "../time/civil.ts";
import { duration, formatDuration } from "../time/duration.ts";
import { formatTime, parseTime } from "../time/value.ts";
import { ExpansionError } from "./rule.ts";
import { Series } from "./series.ts";

export type Split = {
  /** The series before the split, truncated with UNTIL just before it (or an adjusted COUNT); null when the split is at the first instance. */
  head: Event | null;
  /** The split instance and everything after it, as a new series. */
  tail: Event;
  tailUid: string;
};

export type SplitOptions = { evalZone?: string; tailUid?: string };

const rdateStart = (r: RdateValue) => (typeof r === "string" ? r : r.start);

/**
 * "This and following" as a pure function (RFC 5545 has no edit model; this follows what CalDAV
 * clients do). The tail starts at the split instance, keeps the rule (with the remaining COUNT), and
 * takes the RDATEs, EXDATEs and overrides at or after it; a RANGE=THISANDFUTURE override from before
 * the split is carried onto the tail's first affected instance. The tail links back with a raw
 * RELATED-TO;RELTYPE=SIBLING line in x. expand(head) ∪ expand(tail) equals expand(event) instance for
 * instance (times, RECURRENCE-IDs), which test/recur-properties.test.ts checks.
 */
export function splitSeries(uid: string, event: Event, recurrenceId: string, options: SplitOptions = {}): Outcome<Split> {
  const compiled = Series.compile(uid, event, options.evalZone);
  if (!compiled.ok) return compiled;
  const s = compiled.value;
  const d = s.d;
  const rid = parseTime(recurrenceId);
  if (!rid.ok) return rid;
  const K = d.keyOf(rid.value);
  const kDay = Math.floor(s.wallOf(K) / SECONDS_PER_DAY);
  const tailUid = options.tailUid ?? uid + "_R" + s.text(s.wallOf(K)).split("@")[0];
  if (tailUid.length > LIMITS.maxIdLength) return failure("InvalidEdit", "the tail UID is too long; pass tailUid", { tailUid });
  if (tailUid === uid) return failure("DuplicateId", "the tail needs a UID of its own", { uid });

  // Walk the rule from DTSTART up to the split: COUNT used before it, whether the split is an instance, and the tail's first rule instance.
  let headCount = 0;
  let isInstance = false;
  let firstRuleAtOrAfter: { key: number; wall: number } | null = null;
  const stream = s.ruleStream(d.count === undefined ? K : -Infinity);
  let n = 0;
  try {
    for (let b = stream.next(); b; b = stream.next()) {
      const counted = b.source.kind === "rrule" ? (b.source as { n: number }).n + 1 : 1;
      if (b.key < K) {
        headCount = Math.max(headCount, counted);
        continue;
      }
      if (b.key === K && !s.excluded(b.key, b.wall)) isInstance = true;
      if (b.source.kind === "rrule") {
        firstRuleAtOrAfter = { key: b.key, wall: b.wall };
        break;
      }
      if (b.source.kind === "single") break;
      if (++n > LIMITS.maxCount) break;
    }
  } catch (e) {
    if (e instanceof ExpansionError) return e.failure;
    throw e;
  }
  if (d.count === undefined && d.rule) {
    // Without COUNT the stream seeked; headCount is only used with COUNT.
    headCount = 0;
  }
  for (const r of d.rdates) if (r.key === K && !s.excluded(r.key, r.wall)) isInstance = true;
  if (!isInstance) return failure("UnknownInstance", `${recurrenceId} is not an instance of ${uid}`, { uid, recurrenceId });

  const keyOfText = (t: string) => {
    const v = parseTime(t);
    return v.ok ? d.keyOf(v.value) : NaN;
  };
  const exdates = event.exdate ?? [];
  const exBefore = exdates.filter((x) => {
    const v = parseTime(x);
    if (!v.ok) return false;
    return v.value.kind === "date" && s.kind !== "date" ? v.value.day <= kDay : d.keyOf(v.value) < K;
  });
  const exAfter = exdates.filter((x) => {
    const v = parseTime(x);
    if (!v.ok) return false;
    return v.value.kind === "date" && s.kind !== "date" ? v.value.day >= kDay : d.keyOf(v.value) >= K;
  });
  const ovBefore: Record<string, Override> = {};
  const ovAfter: Record<string, Override> = {};
  for (const [k, o] of Object.entries(event.ov ?? {})) (keyOfText(k) < K ? ovBefore : ovAfter)[k] = o;
  const rdBefore = (event.rdate ?? []).filter((r) => keyOfText(rdateStart(r)) < K);
  const rdAfter = (event.rdate ?? []).filter((r) => keyOfText(rdateStart(r)) >= K);

  // Head.
  let head: Event | null = null;
  if (K > d.startKey) {
    head = { ...event };
    delete head.rdate;
    delete head.exdate;
    delete head.ov;
    if (rdBefore.length) head.rdate = rdBefore;
    if (exBefore.length) head.exdate = exBefore;
    if (Object.keys(ovBefore).length) head.ov = ovBefore;
    if (event.rrule) {
      const rule = { ...event.rrule };
      if (rule.count !== undefined) rule.count = headCount;
      else {
        const u = d.until;
        const kv = u?.wall ? s.wallOf(K) : K;
        const endsBefore = u !== null && (u.exclusive ? u.value <= kv : u.value < kv);
        if (!endsBefore) rule.until = untilBefore(s, K);
      }
      if (rule.count === 0) delete head.rrule;
      else head.rrule = rule;
    }
  }

  // Tail.
  const tail: Event = { ...event };
  delete tail.rdate;
  delete tail.exdate;
  delete tail.ov;
  delete tail.rrule;
  const ruleTail = event.rrule && firstRuleAtOrAfter && (event.rrule.count === undefined || event.rrule.count - headCount > 0);
  const startWall = ruleTail ? (firstRuleAtOrAfter as { wall: number }).wall : s.wallOf(K);
  const startKey = ruleTail ? (firstRuleAtOrAfter as { key: number }).key : K;
  tail.start = s.text(startWall);
  if (event.end !== undefined) {
    const end = masterEnd(s, startKey, startWall);
    const back = parseTime(end);
    if (s.kind === "date" || (back.ok && s.d.keyOf(back.value) === s.instantOf(startKey) + d.dur.exact && s.timeline === "instant") || s.kind === "floating") tail.end = end;
    else {
      // The end falls in the second occurrence of a repeated hour, which DTEND text cannot name (T2): keep the exact length as DURATION.
      delete tail.end;
      tail.dur = formatDuration(duration({ seconds: d.dur.exact }));
    }
  }
  if (ruleTail && event.rrule) {
    const rule = { ...event.rrule };
    if (rule.count !== undefined) rule.count -= headCount;
    tail.rrule = rule;
  }
  const kRdate = ruleTail ? undefined : (event.rdate ?? []).find((r) => typeof r !== "string" && keyOfText(r.start) === K);
  if (kRdate && typeof kRdate !== "string") {
    // The tail starts at an RDATE PERIOD: that period's length becomes the tail's own.
    delete tail.end;
    delete tail.dur;
    if ("end" in kRdate) tail.end = kRdate.end;
    else tail.dur = kRdate.dur;
  }
  let tailRdates = rdAfter.filter((r) => ruleTail || keyOfText(rdateStart(r)) !== K);
  if (kRdate) {
    // The tail's own length now comes from that period, so plain RDATEs keep the original length explicitly.
    const dur = formatDuration(duration(s.kind === "date" ? { days: d.dur.days } : { days: d.dur.days, seconds: d.dur.exact }));
    tailRdates = tailRdates.map((r) => (typeof r === "string" ? { start: r, dur } : r));
  }
  if (tailRdates.length) tail.rdate = tailRdates;
  if (exAfter.length) tail.exdate = exAfter;
  const ov: Record<string, Override> = { ...ovAfter };

  // Carry a THISANDFUTURE override from before the split onto the first tail instance it reshapes.
  const carried = s.futureFor(K);
  if (carried && carried.key < K) {
    const later = s.d.futures.filter((f) => f.key >= K).map((f) => f.key);
    const stop = later.length ? Math.min(...later) : Infinity;
    const candidates = s.ruleStream(d.count === undefined ? K : -Infinity);
    const rds = d.rdates.filter((r) => r.key >= K);
    let ri = 0;
    let rb = candidates.next();
    try {
      for (;;) {
        while (rb && rb.key < K) rb = candidates.next();
        const rd = rds[ri];
        let b;
        if (rd && (!rb || rd.key < rb.key)) {
          b = rd;
          ri++;
        } else if (rb) {
          b = rb;
          if (rd && rd.key === rb.key) ri++;
          rb = candidates.next();
        } else break;
        if (b.key >= stop) break;
        if (s.excluded(b.key, b.wall) || d.exact.has(b.key)) continue;
        const inst = s.baseInstance(b);
        const o: Override = { ...carried.ov, start: inst.start, range: "THISANDFUTURE" };
        if (carried.ov.end !== undefined) o.end = inst.end;
        ov[s.text(b.wall)] = o;
        break;
      }
    } catch (e) {
      if (e instanceof ExpansionError) return e.failure;
      throw e;
    }
  }
  if (Object.keys(ov).length) tail.ov = ov;
  tail.x = [...(event.x ?? []), "RELATED-TO;RELTYPE=SIBLING:" + uid];
  return { ok: true, value: { head, tail, tailUid } };
}

/** The master duration applied at (key, wall), ignoring THISANDFUTURE overrides. */
function masterEnd(s: Series, key: number, wall: number): string {
  const from = s.instantOf(key);
  const d = s.d.dur;
  const resolve = s.resolver();
  if (s.kind === "date") return formatTime({ kind: "date", day: Math.floor(wall / SECONDS_PER_DAY) + d.days });
  const to = (d.days ? resolve(wall + d.days * SECONDS_PER_DAY) : from) + d.exact;
  if (s.kind === "utc") return formatTime({ kind: "utc", instant: to });
  if (s.kind === "zoned") return formatTime({ kind: "zoned", local: (s.zone as NonNullable<Series["zone"]>).toLocal(to), zone: (s.zone as NonNullable<Series["zone"]>).name });
  return formatTime({ kind: "floating", local: (s.evalZone as NonNullable<Series["evalZone"]>).toLocal(to) });
}

/** UNTIL that ends a series just before key K, in the form RFC 5545 asks for (UTC for zoned and UTC series). */
function untilBefore(s: Series, K: number): string {
  if (s.kind === "date") return formatTime({ kind: "date", day: Math.floor(K / SECONDS_PER_DAY) - 1 });
  if (s.kind === "floating") return formatTime({ kind: "floating", local: K - 1 });
  return formatTime({ kind: "utc", instant: K - 1 });
}
