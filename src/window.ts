import { canonicalJson } from "./canonical.ts";
import { ExpansionError } from "./recur/rule.ts";
import { Series } from "./recur/series.ts";
import type { Event, RdateValue } from "./schema.ts";
import { SECONDS_PER_DAY } from "./time/civil.ts";
import { exactSeconds, nominalDays, parseDuration } from "./time/duration.ts";
import { formatTime, parseTime } from "./time/value.ts";

/** Affected UTC window: instances outside [from, to) did not change; to = null is unbounded. */
export type AffectedWindow = { from: string; to: string | null };
type Span = { from: number; to: number };

const MIN = -62135596800; // 0001-01-01T00:00:00Z
const MAX = 253402300799; // 9999-12-31T23:59:59Z
const utc = (s: number) => formatTime({ kind: "utc", instant: Math.min(MAX, Math.max(MIN, Math.floor(s))) });
const hull = (a: Span | null, b: Span | null): Span | null => (a && b ? { from: Math.min(a.from, b.from), to: Math.max(a.to, b.to) } : a ?? b);
const rdateStart = (r: RdateValue) => (typeof r === "string" ? r : r.start);

/**
 * A superset of the instants a series' instances occupy: from its earliest possible start (DTSTART, an
 * RDATE or a moved override) to the end of its last instance, Infinity when the rule never ends.
 */
export function seriesSpan(s: Series): Span {
  const d = s.d;
  let from = s.instantOf(d.startKey);
  let to = from;
  for (const r of d.rdates) {
    from = Math.min(from, s.instantOf(r.key));
    to = Math.max(to, s.instantOf(r.key));
  }
  for (const o of d.overrides) {
    from = Math.min(from, o.from);
    to = Math.max(to, o.to);
  }
  if (d.rule) {
    if (d.count === undefined && d.until === null) to = Infinity;
    else if (d.count === undefined && d.until) to = Math.max(to, d.until.wall ? d.until.value + SECONDS_PER_DAY : d.until.value);
    else {
      try {
        const stream = s.ruleStream();
        let last = d.startKey;
        for (let b = stream.next(); b; b = stream.next()) last = b.key;
        to = Math.max(to, s.instantOf(last));
      } catch (e) {
        if (!(e instanceof ExpansionError)) throw e;
        to = Infinity;
      }
    }
  }
  if (d.futures.length) to = to === Infinity ? Infinity : to + d.reach;
  return { from: from - d.lead, to: to === Infinity ? Infinity : to + d.reach };
}

function stripped(e: Event): string {
  const { ov: _o, exdate: _x, rdate: _r, ...rest } = e;
  return canonicalJson(rest);
}

/** Instants around one RECURRENCE-ID / EXDATE / RDATE value of a series. */
function pointSpan(s: Series, text: string, extra = 0): Span | null {
  const v = parseTime(text);
  if (!v.ok) return null;
  const key = s.d.keyOf(v.value);
  const at = v.value.kind === "date" && s.kind !== "date" ? s.instantOf(s.d.keyOf(v.value)) : s.instantOf(key);
  const day = v.value.kind === "date" ? SECONDS_PER_DAY : 0;
  return { from: at - s.d.lead, to: at + day + s.d.reach + extra };
}

function exceptionSpan(s: Series, e: Event, other: Event, spanTo: () => number): Span | null {
  let w: Span | null = null;
  const ov = e.ov ?? {};
  const otherOv = other.ov ?? {};
  for (const [k, o] of Object.entries(ov)) {
    const same = otherOv[k] !== undefined && canonicalJson(otherOv[k]) === canonicalJson(o);
    if (same) continue;
    w = hull(w, pointSpan(s, k));
    const entry = s.d.overrides.find((x) => x.keyText === k);
    if (entry) w = hull(w, { from: entry.from, to: entry.to });
    if (o.range === "THISANDFUTURE" || otherOv[k]?.range === "THISANDFUTURE") {
      const p = pointSpan(s, k);
      if (p) w = hull(w, { from: p.from, to: spanTo() });
    }
  }
  const otherEx = new Set(other.exdate ?? []);
  for (const x of e.exdate ?? []) if (!otherEx.has(x)) w = hull(w, pointSpan(s, x));
  const otherRd = new Set((other.rdate ?? []).map((r) => canonicalJson(r)));
  for (const r of e.rdate ?? []) {
    if (otherRd.has(canonicalJson(r))) continue;
    const p = pointSpan(s, rdateStart(r));
    if (p && typeof r !== "string") {
      let extra = 0;
      if ("end" in r) {
        const end = parseTime(r.end);
        if (end.ok) extra = Math.max(0, s.instantOf(s.d.keyOf(end.value)) - p.from);
      } else {
        const d = parseDuration(r.dur);
        if (d) extra = nominalDays(d) * SECONDS_PER_DAY + exactSeconds(d) + 7200;
      }
      w = hull(w, { from: p.from, to: p.to + extra });
    } else w = hull(w, p);
  }
  return w;
}

/**
 * The affected-window hint of an event change. Created or deleted: the series' span. Master fields
 * changed: the hull of both spans. Only exceptions changed (overrides, EXDATE, RDATE): the hull of the
 * changed instances, running to the series' end for a THISANDFUTURE override. null when the series
 * cannot be evaluated (the UI should re-expand everything).
 */
export function affectedWindow(uid: string, before: Event | null, after: Event | null, zoneBefore: string, zoneAfter: string): AffectedWindow | null {
  const sb = before ? Series.compile(uid, before, zoneBefore) : null;
  const sa = after ? Series.compile(uid, after, zoneAfter) : null;
  if ((sb && !sb.ok) || (sa && !sa.ok)) return null;
  const b = sb?.ok ? sb.value : null;
  const a = sa?.ok ? sa.value : null;
  let w: Span | null;
  if (!b || !a || stripped(before as Event) !== stripped(after as Event) || zoneBefore !== zoneAfter) {
    w = hull(b ? seriesSpan(b) : null, a ? seriesSpan(a) : null);
  } else {
    let end: number | undefined;
    const spanTo = () => (end ??= Math.max(seriesSpan(b).to, seriesSpan(a).to));
    w = hull(exceptionSpan(b, before as Event, after as Event, spanTo), exceptionSpan(a, after as Event, before as Event, spanTo));
  }
  if (!w) return null;
  return { from: utc(w.from), to: w.to === Infinity ? null : utc(w.to) };
}
