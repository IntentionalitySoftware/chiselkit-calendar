import { failure, type Failure, type Outcome } from "../errors.ts";
import { LIMITS } from "../limits.ts";
import type { Event } from "../schema.ts";
import { SECONDS_PER_DAY } from "../time/civil.ts";
import { parseTime, toInstant } from "../time/value.ts";
import { ExpansionError } from "./rule.ts";
import { Series, type Instance } from "./series.ts";

/** A UTC window [from, to). Numbers are epoch seconds; strings are compact CalTime (floating and DATE placed in the evaluation zone). to = null is unbounded. */
export type ExpandWindow = { from: number | string; to: number | string | null };
export type ExpandOptions = { maxInstances?: number };

const SLACK = 2 * SECONDS_PER_DAY;

/** Min-heap ordered by (from, uid, recurrence-id key, recurrence-id text). */
class Heap<T> {
  private readonly items: T[] = [];
  private readonly less: (a: T, b: T) => boolean;
  constructor(less: (a: T, b: T) => boolean) {
    this.less = less;
  }
  get size(): number {
    return this.items.length;
  }
  peek(): T | undefined {
    return this.items[0];
  }
  push(x: T): void {
    const a = this.items;
    a.push(x);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(a[i] as T, a[p] as T)) break;
      [a[i], a[p]] = [a[p] as T, a[i] as T];
      i = p;
    }
  }
  pop(): T | undefined {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length && last !== undefined) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.less(a[l] as T, a[m] as T)) m = l;
        if (r < a.length && this.less(a[r] as T, a[m] as T)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m] as T, a[i] as T];
        i = m;
      }
    }
    return top;
  }
}

type Item = { inst: Instance; ridKey: number };
const itemLess = (a: Item, b: Item): boolean =>
  a.inst.from !== b.inst.from ? a.inst.from < b.inst.from : a.inst.uid !== b.inst.uid ? a.inst.uid < b.inst.uid : a.ridKey !== b.ridKey ? a.ridKey < b.ridKey : a.inst.recurrenceId < b.inst.recurrenceId;

function overlaps(i: Instance, from: number, to: number): boolean {
  return i.from === i.to ? i.from >= from && i.from < to : i.from < to && i.to > from;
}

/** Streams one series' instances overlapping [from, to), in order. */
class SeriesCursor {
  private readonly s: Series;
  private readonly from: number;
  private readonly to: number;
  private readonly heap = new Heap<Item>(itemLess);
  private readonly stream;
  private rdi = 0;
  private pendingRule: ReturnType<ReturnType<Series["ruleStream"]>["next"]> | undefined = undefined;
  private baseDone = false;
  private bound = -Infinity;

  constructor(s: Series, from: number, to: number) {
    this.s = s;
    this.from = from;
    this.to = to;
    const d = s.d;
    this.stream = s.ruleStream(from - d.reach);
    for (const o of d.overrides) {
      if (s.excluded(o.key, s.wallOf(o.key))) continue;
      const inst: Instance = { uid: s.uid, recurrenceId: s.text(o.wall), start: o.startText, end: o.endText, from: o.from, to: o.to, source: { kind: "override", key: o.keyText } };
      if (overlaps(inst, from, to)) this.heap.push({ inst, ridKey: o.key });
    }
    const lo = from - d.reach - SLACK;
    this.stream.skipBefore(lo);
    while (this.rdi < d.rdates.length && (d.rdates[this.rdi] as { key: number }).key < lo) this.rdi++;
  }

  /** Next base item (rule or RDATE) in key order, duplicates removed (the rule wins). */
  private nextBase() {
    const d = this.s.d;
    if (this.pendingRule === undefined) this.pendingRule = this.stream.next();
    const r = this.pendingRule;
    const rd = d.rdates[this.rdi];
    if (rd && (!r || rd.key < r.key || (rd.key === r.key && rd.period))) {
      // An RDATE PERIOD that repeats a rule instance gives that instance its own duration.
      if (r && rd.key === r.key) this.pendingRule = undefined;
      this.rdi++;
      while (this.rdi < d.rdates.length && (d.rdates[this.rdi] as { key: number }).key === rd.key) this.rdi++;
      return rd;
    }
    if (!r) return null;
    this.pendingRule = undefined;
    while (this.rdi < d.rdates.length && (d.rdates[this.rdi] as { key: number }).key === r.key) this.rdi++;
    return r;
  }

  next(): Item | null {
    const s = this.s;
    const d = s.d;
    for (;;) {
      const top = this.heap.peek();
      if (top && (this.baseDone || top.inst.from < this.bound)) return this.heap.pop() as Item;
      if (this.baseDone) return null;
      const b = this.nextBase();
      if (!b) {
        this.baseDone = true;
        continue;
      }
      this.bound = b.key - d.lead;
      if (this.bound >= this.to) {
        this.baseDone = true;
        continue;
      }
      if (s.excluded(b.key, b.wall) || d.exact.has(b.key)) continue;
      const inst = s.baseInstance(b);
      if (overlaps(inst, this.from, this.to)) this.heap.push({ inst, ridKey: b.key });
    }
  }
}

/** A lazy, deterministic expansion. Iterating may throw ExpansionError (TooManyInstances, InvalidRecurrence "noMatch"). */
export class Expansion implements Iterable<Instance> {
  private readonly cursors: SeriesCursor[];
  private readonly max: number;

  constructor(cursors: SeriesCursor[], max: number) {
    this.cursors = cursors;
    this.max = max;
  }

  *[Symbol.iterator](): Iterator<Instance> {
    const heap = new Heap<{ item: Item; c: SeriesCursor }>((a, b) => itemLess(a.item, b.item));
    for (const c of this.cursors) {
      const item = c.next();
      if (item) heap.push({ item, c });
    }
    let n = 0;
    while (heap.size) {
      const top = heap.pop() as { item: Item; c: SeriesCursor };
      if (++n > this.max) {
        throw new ExpansionError(failure("TooManyInstances", `the query produced more than ${this.max} instances; narrow the window`, { max: this.max }));
      }
      yield top.item.inst;
      const next = top.c.next();
      if (next) heap.push({ item: next, c: top.c });
    }
  }
}

function windowBound(v: number | string | null, evalZone: string | undefined, name: string): Outcome<number> {
  if (v === null) return { ok: true, value: Infinity };
  if (typeof v === "number") return Number.isFinite(v) ? { ok: true, value: v } : failure("InvalidTime", `window ${name} must be finite`);
  const t = parseTime(v);
  if (!t.ok) return t;
  return toInstant(t.value, evalZone === undefined ? {} : { zone: evalZone });
}

/**
 * Expand series over a UTC window, lazily, in (start instant, UID, RECURRENCE-ID) order. An instance is
 * included when it overlaps [from, to); a zero-length instance when from <= start < to. Floating and
 * all-day series are placed in evalZone (M1 T1, T3). Values are checked up front; iteration throws
 * ExpansionError when the per-query cap (LIMITS.maxInstancesPerQuery) or the no-match guard is hit.
 */
export function expand(events: Readonly<Record<string, Event>>, window: ExpandWindow, evalZone?: string, options: ExpandOptions = {}): Outcome<Expansion> {
  const from = windowBound(window.from, evalZone, "from");
  if (!from.ok) return from;
  const to = windowBound(window.to, evalZone, "to");
  if (!to.ok) return to;
  const max = Math.min(options.maxInstances ?? LIMITS.maxInstancesPerQuery, LIMITS.maxInstancesPerQuery);
  const cursors: SeriesCursor[] = [];
  for (const uid of Object.keys(events).sort()) {
    const s = Series.compile(uid, events[uid] as Event, evalZone);
    if (!s.ok) return s;
    cursors.push(new SeriesCursor(s.value, from.value, to.value));
  }
  return { ok: true, value: new Expansion(cursors, max) };
}

/** expand() collected into an array, with limit errors returned as failures. */
export function expandAll(events: Readonly<Record<string, Event>>, window: ExpandWindow, evalZone?: string, options: ExpandOptions = {}): Outcome<Instance[]> {
  const e = expand(events, window, evalZone, options);
  if (!e.ok) return e;
  try {
    return { ok: true, value: [...e.value] };
  } catch (err) {
    if (err instanceof ExpansionError) return err.failure as Failure;
    throw err;
  }
}
