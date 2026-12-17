import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { expandAll, splitSeries, type Event, type Instance } from "../src/index.ts";
import { rng, ruleVectors, setVectors, type RecurSeed } from "../scripts/lib/recur-corpus.ts";
import { vectorEvent } from "./recur/vector-event.ts";

/**
 * Recurrence properties over seeded series from the M2 corpus (vectors/recur/seed.json): window
 * union, COUNT prefix, EXDATE exactness, single-override exactness and the split identity.
 */
const seed = JSON.parse(readFileSync(new URL("../vectors/recur/seed.json", import.meta.url), "utf8")) as RecurSeed;
const random = rng(seed.seed, "properties");
const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
const YEAR = 365 * 86400;

type Case = { id: string; ev: Event; zone: string };
const timed = (ev: Event) => ev.start.length > 8;
const cases: Case[] = [
  ...ruleVectors(seed).filter((_, i) => i % 9 === 0),
  ...setVectors(seed).filter((_, i) => i % 2 === 0),
]
  .map((v) => ({ id: v.id, ev: vectorEvent(v), zone: v.zone ?? "America/Chicago" }))
  // Series that the per-query cap or the no-match guard stops (sub-daily rules without an end, rules that never match) are covered by test/recur-unit.test.ts.
  .filter((c) => expandAll({ u: c.ev }, { from: -4e9, to: 4e11 }, c.zone).ok);

function all(ev: Event, zone: string, from: number, to: number, uid = "u"): Instance[] {
  const r = expandAll({ [uid]: ev }, { from, to }, zone);
  if (!r.ok) throw new Error(r.code + " " + r.message);
  return r.value;
}
const startOf = (c: Case) => {
  const r = all({ ...c.ev, rrule: undefined as never, rdate: undefined as never, ov: undefined as never, exdate: undefined as never }, c.zone, -4e9, 4e11);
  return (r[0] as Instance).from;
};
const shape = (i: Instance) => [i.recurrenceId, i.start, i.end, i.from, i.to].join(" ");
const clean = (ev: Event): Event => JSON.parse(JSON.stringify(ev));

test("expand over a window equals the union of expand over its sub-windows, in order", () => {
  let checked = 0;
  for (const c of cases) {
    const t0 = startOf(c) - int(0, 5) * 86400;
    const t1 = t0 + int(10, 400) * 86400;
    const whole = all(c.ev, c.zone, t0, t1);
    const cuts = [t0, ...Array.from({ length: int(1, 6) }, () => int(t0, t1)).sort((a, b) => a - b), t1];
    const seen = new Map<string, Instance>();
    for (let i = 0; i + 1 < cuts.length; i++) for (const x of all(c.ev, c.zone, cuts[i] as number, cuts[i + 1] as number)) seen.set(x.recurrenceId + "|" + x.from, x);
    const union = [...seen.values()].sort((a, b) => a.from - b.from || (a.recurrenceId < b.recurrenceId ? -1 : 1));
    assert.deepEqual(union.map(shape), whole.map(shape), c.id);
    for (let i = 1; i < whole.length; i++) assert.ok((whole[i - 1] as Instance).from <= (whole[i] as Instance).from, c.id + " is ordered");
    checked += whole.length;
  }
  assert.ok(checked > 10_000, "only " + checked + " instances checked");
});

test("COUNT truncation is a prefix", () => {
  let n = 0;
  for (const c of cases) {
    if (!c.ev.rrule || c.ev.rrule.count === undefined || c.ev.rrule.count < 2) continue;
    const full = all(c.ev, c.zone, -4e9, 4e11);
    const k = int(1, c.ev.rrule.count - 1);
    const cut = all({ ...c.ev, rrule: { ...c.ev.rrule, count: k } }, c.zone, -4e9, 4e11);
    const ruleOnly = (xs: Instance[]) => xs.filter((x) => x.source.kind === "rrule" && !x.future).map(shape);
    const kept = ruleOnly(full).filter((s) => cut.some((x) => shape(x) === s));
    assert.deepEqual(ruleOnly(cut), ruleOnly(full).slice(0, ruleOnly(cut).length), c.id);
    assert.deepEqual(ruleOnly(cut), kept.slice(0, ruleOnly(cut).length), c.id);
    n++;
  }
  assert.ok(n > 300, "only " + n + " COUNT rules");
});

test("EXDATE removes exactly its instances and nothing else (COUNT is not refunded)", () => {
  let n = 0;
  for (const c of cases) {
    const ev = clean(c.ev);
    delete ev.exdate;
    const t0 = startOf(c) - 86400;
    const t1 = t0 + 3 * YEAR;
    const base = all(ev, c.zone, t0, t1).filter((x) => x.source.kind !== "override");
    if (base.length < 2) continue;
    const picked = new Set(Array.from({ length: int(1, Math.min(4, base.length)) }, () => base[int(0, base.length - 1)] as Instance));
    const withEx = all({ ...ev, exdate: [...picked].map((x) => x.recurrenceId) }, c.zone, t0, t1);
    const expected = all(ev, c.zone, t0, t1).filter((x) => ![...picked].some((p) => p.recurrenceId === x.recurrenceId));
    assert.deepEqual(withEx.map(shape), expected.map(shape), c.id);
    n++;
  }
  assert.ok(n > 400, "only " + n + " cases");
});

test("an override replaces exactly one instance", () => {
  let n = 0;
  for (const c of cases) {
    if (!c.ev.rrule || c.ev.ov) continue;
    const t0 = startOf(c) - 86400;
    const t1 = t0 + 3 * YEAR;
    const before = all(c.ev, c.zone, -4e9, 4e11).filter((x) => x.from < t1);
    if (before.length < 2) continue;
    const victim = before[int(0, before.length - 1)] as Instance;
    const moved = timed(c.ev) ? victim.start.replace(/T(\d\d)/, (_, h) => "T" + String((Number(h) + 5) % 24).padStart(2, "0")) : victim.start;
    const ev = { ...c.ev, ov: { [victim.recurrenceId]: { start: moved, title: "moved" } } };
    const after = all(ev, c.zone, -4e9, 4e11).filter((x) => x.from < t1 + 2 * 86400);
    const others = (xs: Instance[]) => xs.filter((x) => x.recurrenceId !== victim.recurrenceId).map(shape);
    assert.deepEqual(others(after).filter((s) => Number(s.split(" ")[3]) < t1), others(before).filter((s) => Number(s.split(" ")[3]) < t1), c.id);
    const replaced = after.filter((x) => x.recurrenceId === victim.recurrenceId);
    assert.equal(replaced.length, 1, c.id);
    assert.deepEqual((replaced[0] as Instance).source, { kind: "override", key: victim.recurrenceId }, c.id);
    n++;
  }
  assert.ok(n > 400, "only " + n + " cases");
});

test("split identity: expand(head) ∪ expand(tail) equals expand(series)", () => {
  let n = 0;
  for (const c of cases) {
    const t0 = startOf(c) - 86400;
    const t1 = t0 + 4 * YEAR;
    const whole = all(c.ev, c.zone, t0, t1);
    const base = whole.filter((x) => x.source.kind === "rrule" || x.source.kind === "rdate");
    if (base.length < 1) continue;
    for (let k = 0; k < 2; k++) {
      const at = base[int(0, base.length - 1)] as Instance;
      const r = splitSeries("u", c.ev, at.recurrenceId, { evalZone: c.zone });
      assert.ok(r.ok, c.id + " " + (!r.ok ? r.message : ""));
      const { head, tail, tailUid } = r.value;
      assert.ok(tail.x?.includes("RELATED-TO;RELTYPE=SIBLING:u"), c.id);
      const parts = [...(head ? all(head, c.zone, t0, t1) : []), ...all(tail, c.zone, t0, t1, tailUid)];
      const key = (i: Instance) => i.from + " " + i.recurrenceId.split("@")[0] + " " + i.start + " " + i.end + " " + i.to;
      assert.deepEqual(parts.map(key).sort(), whole.map(key).sort(), c.id + " split at " + at.recurrenceId);
      if (head) assert.ok(all(head, c.zone, t0, t1).every((i) => i.from < at.from || i.source.kind === "override"), c.id + " head ends before the split");
      n++;
    }
  }
  assert.ok(n > 1000, "only " + n + " splits");
});
