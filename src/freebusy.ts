import type { Outcome } from "./errors.ts";
import { expand } from "./recur/expand.ts";
import { ExpansionError } from "./recur/rule.ts";
import type { Instance } from "./recur/series.ts";
import type { Event, Override, State } from "./schema.ts";
import { merge, subtract, type Span } from "./spans.ts";

/** RFC 5545 FBTYPE of a busy interval. Time outside availability is reported separately (BUSY-UNAVAILABLE). */
export type BusyType = "BUSY" | "BUSY-TENTATIVE";
/** A read-only busy interval supplied by the caller (for example another artifact's freeBusy). */
export type ExternalBusy = { who: string; from: number; to: number; type: BusyType };
/** One participant's busy time in a window: busy and tentative are merged span lists, tentative excludes busy. */
export type Busy = { who: string; resource: boolean; busy: Span[]; tentative: Span[] };

const lower = (s: string) => s.toLowerCase();

/** Expanded instances of the given series overlapping [from, to), in M2 order. */
export function instancesOf(events: Record<string, Event>, from: number, to: number, zone: string, maxInstances?: number): Outcome<Instance[]> {
  const e = expand(events, { from, to }, zone, maxInstances === undefined ? {} : { maxInstances });
  if (!e.ok) return e;
  try {
    return { ok: true, value: [...e.value] };
  } catch (err) {
    if (err instanceof ExpansionError) return err.failure;
    throw err;
  }
}

const NONE = 0;
const TENTATIVE = 1;
const BUSY = 2;

/**
 * Who an instance makes busy, and how:
 * - a resource it books (Event.res);
 * - an attendee by PARTSTAT: DECLINED and DELEGATED are free, TENTATIVE is tentative, NEEDS-ACTION and
 *   ACCEPTED (or none) are busy; ROLE=NON-PARTICIPANT is free;
 * - otherwise the organizer, and the owner of the event's calendar.
 * An attendee entry decides for that address even when it is also the organizer or owner. STATUS:TENTATIVE
 * makes every busy participant tentative. Addresses compare case-insensitively.
 */
function involvement(src: Event | Override, owner: string | undefined, persons: Map<string, number[]>, resources: Map<string, number[]>, out: Map<number, number>): void {
  const base = src.status === "TENTATIVE" ? TENTATIVE : BUSY;
  const raise = (i: number, level: number) => out.set(i, Math.max(out.get(i) ?? NONE, level));
  for (const id of src.res ?? []) for (const i of resources.get(id) ?? []) raise(i, base);
  if (!persons.size) return;
  const decided = new Set<number>();
  for (const a of src.att ?? []) {
    const idx = persons.get(lower(a.addr));
    if (!idx) continue;
    const level = a.ps === "DECLINED" || a.ps === "DELEGATED" || a.role === "NON-PARTICIPANT" ? NONE : a.ps === "TENTATIVE" ? TENTATIVE : base;
    for (const i of idx) {
      decided.add(i);
      raise(i, level);
    }
  }
  for (const addr of [src.org, owner])
    if (addr !== undefined) for (const i of persons.get(lower(addr)) ?? []) if (!decided.has(i)) raise(i, base);
}

/** Whether any version of a series (master or override) names one of the participants. */
function mentions(e: Event, owner: string | undefined, persons: Map<string, number[]>, resources: Map<string, number[]>): boolean {
  if (owner !== undefined && persons.has(lower(owner))) return true;
  const hit = (src: Event | Override) =>
    (src.res ?? []).some((id) => resources.has(id)) || (src.org !== undefined && persons.has(lower(src.org))) || (src.att ?? []).some((a) => persons.has(lower(a.addr)));
  if (hit(e)) return true;
  for (const o of Object.values(e.ov ?? {})) if (hit(o)) return true;
  return false;
}

/**
 * Busy time of each participant (calendar address) or resource (resource id) within [from, to), from the
 * state's OPAQUE, not CANCELLED instances (expanded in zone, so floating and all-day events follow T1/T3)
 * plus the external intervals. Output order follows who.
 */
export function computeBusy(state: State, who: readonly string[], from: number, to: number, zone: string, external: readonly ExternalBusy[] = []): Outcome<Busy[]> {
  const persons = new Map<string, number[]>();
  const resources = new Map<string, number[]>();
  const isResource = who.map((w) => Object.hasOwn(state.res, w));
  who.forEach((w, i) => {
    const map = isResource[i] ? resources : persons;
    const key = isResource[i] ? w : lower(w);
    map.set(key, [...(map.get(key) ?? []), i]);
  });
  const events: Record<string, Event> = {};
  for (const [uid, e] of Object.entries(state.events)) if (mentions(e, state.cals[e.cal]?.owner, persons, resources)) events[uid] = e;
  const all = instancesOf(events, from, to, zone);
  if (!all.ok) return all;
  const busy: Span[][] = who.map(() => []);
  const tent: Span[][] = who.map(() => []);
  const levels = new Map<number, number>();
  for (const inst of all.value) {
    if (inst.to <= inst.from) continue;
    const e = state.events[inst.uid] as Event;
    const src: Event | Override = inst.source.kind === "override" ? ((e.ov as Record<string, Override>)[inst.source.key] as Override) : e;
    if (src.status === "CANCELLED" || src.transp === "TRANSPARENT") continue;
    levels.clear();
    involvement(src, state.cals[e.cal]?.owner, persons, resources, levels);
    const span: Span = [Math.max(from, inst.from), Math.min(to, inst.to)];
    for (const [i, level] of levels) {
      if (level === BUSY) (busy[i] as Span[]).push([span[0], span[1]]);
      else if (level === TENTATIVE) (tent[i] as Span[]).push([span[0], span[1]]);
    }
  }
  for (const x of external) {
    const a = Math.max(from, x.from);
    const b = Math.min(to, x.to);
    if (b <= a) continue;
    const xr = Object.hasOwn(state.res, x.who);
    for (const i of (xr ? resources.get(x.who) : persons.get(lower(x.who))) ?? []) (x.type === "BUSY" ? (busy[i] as Span[]) : (tent[i] as Span[])).push([a, b]);
  }
  return {
    ok: true,
    value: who.map((w, i) => {
      const b = merge(busy[i] as Span[]);
      return { who: w, resource: isResource[i] as boolean, busy: b, tentative: subtract(merge(tent[i] as Span[]), b) };
    }),
  };
}

/** Busy and tentative spans as one list ordered by start, each typed with its FBTYPE. */
export function typed(b: Busy): { from: number; to: number; type: BusyType }[] {
  const out = [...b.busy.map(([from, to]) => ({ from, to, type: "BUSY" as BusyType })), ...b.tentative.map(([from, to]) => ({ from, to, type: "BUSY-TENTATIVE" as BusyType }))];
  return out.sort((x, y) => x.from - y.from);
}
