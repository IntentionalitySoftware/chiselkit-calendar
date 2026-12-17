import { z } from "zod";
import { failure, type Outcome } from "./errors.ts";
import { exportIcs } from "./ics/export.ts";
import { LIMITS } from "./limits.ts";
import { expand } from "./recur/expand.ts";
import { ExpansionError } from "./recur/rule.ts";
import type { Instance } from "./recur/series.ts";
import { CalTime, Id, type Event, type Override, type State } from "./schema.ts";
import { formatTime, parseTime, toInstant } from "./time/value.ts";

const opt = <T extends z.ZodType>(schema: T) => schema.exactOptional();
const Bound = z.union([CalTime, z.number().int()]);
/** A UTC window [from, to): CalTime text (floating and DATE in the calendar zone) or epoch seconds. */
export const ReadWindow = z.object({ from: Bound, to: Bound }).strict();
const Who = z.string().min(1).max(LIMITS.maxIdLength);

/** Domain reads (the kit-owned read entrypoint; src/brain.ts runs them on Brain read({at})). */
export const ReadQuery = z.discriminatedUnion("read", [
  z
    .object({
      read: z.literal("expand"),
      window: ReadWindow,
      cals: opt(z.array(Id).min(1).max(256)),
      uids: opt(z.array(z.string().min(1).max(LIMITS.maxIdLength)).min(1).max(LIMITS.maxEvents)),
      maxInstances: opt(z.number().int().min(1).max(LIMITS.maxInstancesPerQuery)),
    })
    .strict(),
  z.object({ read: z.literal("freeBusy"), who: z.array(Who).min(1).max(64), window: ReadWindow }).strict(),
  z
    .object({
      read: z.literal("exportIcs"),
      cal: opt(Id),
      after: opt(z.string().min(1).max(LIMITS.maxIdLength)),
      maxBytes: opt(z.number().int().min(4096).max(LIMITS.maxIcsBytes)),
      clockMs: opt(z.number().int()),
    })
    .strict(),
]);
export type ReadQuery = z.infer<typeof ReadQuery>;

type J = null | boolean | number | string | J[] | { [k: string]: J };
const utc = (s: number) => formatTime({ kind: "utc", instant: s });

function bound(v: string | number, zone: string): Outcome<number> {
  if (typeof v === "number") return { ok: true, value: v };
  const t = parseTime(v);
  return t.ok ? toInstant(t.value, { zone }) : t;
}

function window(state: State, w: { from: string | number; to: string | number }): Outcome<{ from: number; to: number }> {
  const from = bound(w.from, state.zone);
  if (!from.ok) return from;
  const to = bound(w.to, state.zone);
  if (!to.ok) return to;
  if (to.value <= from.value) return failure("InvalidQuery", "the window must end after it starts", { window: w });
  return { ok: true, value: { from: from.value, to: to.value } };
}

function collect(events: Record<string, Event>, from: number, to: number, zone: string, max?: number): Outcome<Instance[]> {
  const e = expand(events, { from, to }, zone, max === undefined ? {} : { maxInstances: max });
  if (!e.ok) return e;
  try {
    return { ok: true, value: [...e.value] };
  } catch (err) {
    if (err instanceof ExpansionError) return err.failure;
    throw err;
  }
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether an instance makes who busy: a resource it books, or the organizer, an attendee who has not declined, or the owner of its calendar. */
function involves(state: State, e: Event, src: Event | Override, who: string): boolean {
  if (Object.hasOwn(state.res, who)) return (src.res ?? []).includes(who);
  if (src.org !== undefined && sameAddress(src.org, who)) return true;
  if ((src.att ?? []).some((a) => sameAddress(a.addr, who) && a.ps !== "DECLINED")) return true;
  const owner = state.cals[e.cal]?.owner;
  return owner !== undefined && sameAddress(owner, who);
}

/**
 * Pure domain reads on a state. expand: instances in the window (M2 order and provenance).
 * freeBusy: for each participant address or resource id, the union of its busy intervals in the
 * window (OPAQUE, not CANCELLED, clipped to the window); M5 adds slot finding. exportIcs: one page of
 * iCalendar text (M3), with DTSTAMP from clockMs.
 */
export function readCalendar(state: State, query: unknown, inputs: { clockMs?: number } = {}): Outcome<J> {
  const parsed = ReadQuery.safeParse(query);
  if (!parsed.success) return failure("InvalidQuery", "the query does not match the calendar read schema", { issues: parsed.error.issues.slice(0, 8).map((i) => ({ path: i.path.map(String).join("."), message: i.message })) });
  const q = parsed.data;
  if (q.read === "exportIcs") {
    const clockMs = q.clockMs ?? inputs.clockMs;
    if (clockMs === undefined) return failure("InvalidQuery", "exportIcs needs clockMs for DTSTAMP");
    const r = exportIcs(state, { clockMs, ...(q.cal !== undefined ? { cal: q.cal } : {}), ...(q.after !== undefined ? { after: q.after } : {}), ...(q.maxBytes !== undefined ? { maxBytes: q.maxBytes } : {}) });
    return r.ok ? { ok: true, value: r.value } : r;
  }
  const w = window(state, q.window);
  if (!w.ok) return w;
  const { from, to } = w.value;
  if (q.read === "expand") {
    const cals = q.cals ? new Set(q.cals) : null;
    const uids = q.uids ? new Set(q.uids) : null;
    const events: Record<string, Event> = {};
    for (const [uid, e] of Object.entries(state.events)) if ((!cals || cals.has(e.cal)) && (!uids || uids.has(uid))) events[uid] = e;
    const r = collect(events, from, to, state.zone, q.maxInstances);
    if (!r.ok) return r;
    return { ok: true, value: { window: { from: utc(from), to: utc(to) }, count: r.value.length, instances: r.value as unknown as J[] } };
  }
  const all = collect(state.events, from, to, state.zone);
  if (!all.ok) return all;
  const busy: J[] = [];
  for (const who of q.who) {
    const spans: [number, number][] = [];
    for (const inst of all.value) {
      const e = state.events[inst.uid] as Event;
      const src: Event | Override = inst.source.kind === "override" ? ((e.ov as Record<string, Override>)[inst.source.key] as Override) : e;
      if (src.status === "CANCELLED" || src.transp === "TRANSPARENT") continue;
      if (inst.to <= inst.from || !involves(state, e, src, who)) continue;
      spans.push([Math.max(from, inst.from), Math.min(to, inst.to)]);
    }
    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: [number, number][] = [];
    for (const s of spans) {
      const last = merged[merged.length - 1];
      if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
      else merged.push([s[0], s[1]]);
    }
    busy.push({ who, intervals: merged.map(([a, b]) => ({ from: utc(a), to: utc(b) })) });
  }
  return { ok: true, value: { window: { from: utc(from), to: utc(to) }, busy } };
}
