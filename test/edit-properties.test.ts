import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarKit, canonicalJson, expandAll, type Change, type Edit, type Event, type Instance, type State } from "../src/index.ts";
import { rng } from "../scripts/lib/recur-corpus.ts";
import { state as fixture } from "./fixtures.ts";

// Seeded random edit sequences (blocking, committed seed). Every applied edit: its inverse restores the
// state exactly, the changes name exactly the records that differ, and no instance outside an event
// change's affected window moved. Every refusal leaves the state unchanged.
const SEED = "chiselkit-calendar/m4/edits/1";
const STEPS = 400;
const inputs = { clockMs: Date.UTC(2026, 11, 16, 12), seed: "1", timeZone: "UTC" };
const ZONES = ["America/Chicago", "Europe/Berlin", "Asia/Kolkata", "UTC"];
const RANGE = { from: "20260601T000000Z", to: "20280601T000000Z" };

const pad = (n: number) => String(n).padStart(2, "0");

function instances(s: State, uid: string): Instance[] {
  const e = s.events[uid];
  if (!e) return [];
  const r = expandAll({ [uid]: e }, RANGE, s.zone);
  return r.ok ? r.value : [];
}

function randomEdit(r: () => number, s: State, n: number): Edit {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const uids = Object.keys(s.events).sort();
  const zone = pick(ZONES);
  const when = (day: number, hour: number) => `2027${pad(1 + (day % 12))}${pad(1 + (day % 28))}T${pad(hour)}${pick(["00", "30"])}00@${zone}`;
  const k = r();
  if (k < 0.18 || uids.length === 0) {
    const rule = r() < 0.6 ? { freq: pick(["DAILY", "WEEKLY", "MONTHLY"] as const), ...(r() < 0.5 ? { count: 5 + Math.floor(r() * 40) } : {}), ...(r() < 0.3 ? { interval: 2 } : {}) } : undefined;
    return { op: "createEvent", uid: `gen-${n}@example.com`, event: { cal: "work", start: when(Math.floor(r() * 300), 7 + Math.floor(r() * 10)), dur: pick(["PT30M", "PT1H", "PT45M"]), title: `Meeting ${n}`, ...(rule ? { rrule: rule } : {}), ...(r() < 0.3 ? { res: ["room-4b"] } : {}) } };
  }
  const uid = pick(uids);
  const list = instances(s, uid);
  const inst = list.length ? pick(list) : undefined;
  const rid = inst?.recurrenceId ?? (s.events[uid] as Event).start;
  if (k < 0.3) return { op: "updateEvent", uid, scope: "instance", recurrenceId: rid, patch: { title: `Changed ${n}` } };
  if (k < 0.42) return { op: "moveInstance", uid, recurrenceId: rid, start: when(Math.floor(r() * 300), 8 + Math.floor(r() * 8)) };
  if (k < 0.52) return { op: "cancelInstance", uid, recurrenceId: rid };
  if (k < 0.62) return { op: "updateEvent", uid, scope: "thisAndFollowing", recurrenceId: rid, patch: r() < 0.5 ? { loc: `Room ${n}` } : { start: when(Math.floor(r() * 300), 9) } };
  if (k < 0.72) return { op: "updateEvent", uid, scope: "series", patch: r() < 0.5 ? { title: `Series ${n}` } : { start: when(Math.floor(r() * 300), 11) } };
  if (k < 0.8) return { op: "setRecurrence", uid, rrule: r() < 0.2 ? null : { freq: pick(["DAILY", "WEEKLY"] as const), byday: [pick(["MO", "TU", "WE", "TH", "FR"] as const)], ...(r() < 0.5 ? { count: 10 } : {}) } };
  if (k < 0.86) return { op: "deleteEvent", uid };
  if (k < 0.9) return { op: "updateEvent", uid: "missing@example.com", scope: "series", patch: { title: "x" } };
  return { op: "moveInstance", uid, recurrenceId: `20990101T000000@${zone}`, start: when(1, 9) };
}

const brief = (i: Instance) => `${i.recurrenceId}|${i.from}|${i.to}|${i.source.kind}`;
const toSec = (t: string) => Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(9, 11), +t.slice(11, 13), +t.slice(13, 15)) / 1000;

test(`seeded edit sequences: inverse, exact changes and sound affected windows (${STEPS} steps)`, () => {
  const r = rng(SEED, "sequence");
  let s: State = fixture;
  let applied = 0;
  let refusedCount = 0;
  for (let n = 0; n < STEPS; n++) {
    const edit = randomEdit(r, s, n);
    const before = canonicalJson(s);
    const out = calendarKit.apply(s, [edit], inputs);
    if (!out.ok) {
      refusedCount++;
      assert.equal(canonicalJson(s), before, `step ${n}: refusal changed the state`);
      continue;
    }
    applied++;
    const next = out.value.state;
    const back = calendarKit.apply(next, out.value.previous ?? [], inputs);
    assert.ok(back.ok);
    assert.equal(canonicalJson(back.value.state), before, `step ${n} ${edit.op}: inverse did not restore`);
    const changed = new Set(Object.keys({ ...s.events, ...next.events }).filter((u) => canonicalJson(s.events[u] ?? null) !== canonicalJson(next.events[u] ?? null)));
    const reported = out.value.changes.filter((c): c is Extract<Change, { kind: "event" }> => c.kind === "event");
    assert.deepEqual(new Set(reported.map((c) => c.uid)), changed, `step ${n}: changes do not match the diff`);
    for (const c of reported) {
      assert.ok(c.window, `step ${n}: ${c.uid} has no window`);
      const from = toSec(c.window.from);
      const to = c.window.to === null ? Infinity : toSec(c.window.to);
      const outside = (i: Instance) => i.to <= from || i.from >= to || (i.from === i.to && i.from < from);
      const a = instances(s, c.uid).filter(outside).map(brief);
      const b = instances(next, c.uid).filter(outside).map(brief);
      assert.deepEqual(b, a, `step ${n} ${edit.op} ${c.uid}: an instance outside [${c.window.from}, ${c.window.to}) changed`);
    }
    s = next;
  }
  assert.ok(applied > STEPS / 2, `only ${applied} edits applied`);
  assert.ok(refusedCount > 10, `only ${refusedCount} refusals`);
});
