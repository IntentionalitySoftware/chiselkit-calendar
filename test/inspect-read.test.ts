import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFLICT_HORIZON_DAYS, calendarKit, canonicalJson, readCalendar, utf8Length, type Edit, type State } from "../src/index.ts";
import { state } from "./fixtures.ts";

const inputs = { clockMs: Date.UTC(2026, 11, 16, 12), seed: "1", timeZone: "UTC" };
const C = "America/Chicago";
const UID = "standup-1@example.com";
const ok = <T>(r: { ok: true; value: T } | { ok: false; code: string; message: string }): T => {
  if (!r.ok) assert.fail(`${r.code}: ${r.message}`);
  return r.value;
};
const apply = (s: State, e: Edit[]) => ok(calendarKit.apply(s, e, inputs)).state;

test("describe fits any budget it accepts and says what it left out", () => {
  let s = state;
  for (let i = 0; i < 60; i++) s = apply(s, [{ op: "createEvent", uid: `e${i}`, event: { cal: "work", start: `202702${String(1 + (i % 28)).padStart(2, "0")}T100000@${C}`, title: `Meeting ${i} `.repeat(20) } }]);
  for (const budget of [400, 600, 1000, 2000, 5000, 20000, 100000]) {
    const d = ok(calendarKit.describe(s, budget)) as Record<string, unknown>;
    assert.ok(utf8Length(canonicalJson(d)) <= budget, `budget ${budget}`);
    if (budget < 20000) assert.equal(d.truncated, true);
  }
  const full = ok(calendarKit.describe(s, 100000)) as Record<string, any>;
  assert.equal(full.truncated, undefined);
  assert.equal(full.events.length, 61);
  assert.equal(full.counts.recurring, 1);
  const small = calendarKit.describe(s, 50);
  assert.equal(!small.ok && small.code, "BudgetTooSmall");
});

test("trace explains DTSTART, RRULE instances, RDATEs, overrides, EXDATEs and DST gaps", () => {
  const s = apply(state, [
    { op: "setRecurrence", uid: UID, rrule: { freq: "WEEKLY", byday: ["MO", "WE", "FR"] }, rdate: [`20270102T093000@${C}`] },
    { op: "createEvent", uid: "gap", event: { cal: "work", start: `20270308T023000@${C}`, rrule: { freq: "DAILY", count: 10 } } },
  ]);
  const q = (uid: string, recurrenceId: string) => ok(calendarKit.trace(s, { uid, recurrenceId })) as Record<string, any>;
  assert.equal(q(UID, `20270104T093000@${C}`).source.kind, "dtstart");
  const r = q(UID, `20270108T093000@${C}`);
  assert.deepEqual([r.exists, r.source.kind, r.source.n, r.source.rrule], [true, "rrule", 2, "FREQ=WEEKLY;BYDAY=MO,WE,FR"]);
  assert.deepEqual(q(UID, `20270102T093000@${C}`).source, { kind: "rdate", index: 0, value: `20270102T093000@${C}` });
  const o = q(UID, `20270322T093000@${C}`);
  assert.equal(o.source.kind, "override");
  assert.equal(o.start, `20270322T100000@${C}`);
  assert.equal(o.source.generatedBy.kind, "rrule");
  assert.deepEqual([q(UID, `20270315T093000@${C}`).exists, q(UID, `20270315T093000@${C}`).reason], [false, "exdate"]);
  assert.equal(q("gap", `20270314T023000@${C}`).reason, "nonexistentLocalTime");
  assert.equal(q(UID, `20270105T093000@${C}`).reason, "notGenerated");
  const bad = calendarKit.trace(s, { uid: UID });
  assert.equal(!bad.ok && bad.code, "InvalidQuery");
  const unknown = calendarKit.trace(s, { uid: "nope", recurrenceId: "20270101" });
  assert.equal(!unknown.ok && unknown.code, "UnknownEvent");
});

test("verifyIntegrity reports structural issues and keeps double bookings separate", () => {
  assert.deepEqual((calendarKit.verifyIntegrity(state) as any).issues, []);
  const broken: State = structuredClone(state);
  const e = broken.events[UID] as any;
  e.ov["20270323T093000@America/Chicago"] = { start: "20270323T100000@America/Chicago" };
  e.exdate.push("20270401");
  e.rdate = ["20270401"];
  e.res = ["room-4b", "room-gone"];
  broken.events.lost = { cal: "nope", start: "20270101T100000@Mars/Olympus" };
  broken.events.orphan = { cal: "work", start: "20270101T100000Z", x: ["RECURRENCE-ID:20270101T100000Z"] };
  broken.avail.someone = { zone: "Mars/Olympus", windows: [] };
  const v = calendarKit.verifyIntegrity(broken) as any;
  const codes = v.issues.map((i: { code: string }) => i.code).sort();
  assert.equal(v.valid, false);
  for (const c of ["overrideWithoutMaster", "rdateTypeMismatch", "danglingResource", "danglingCalendar", "unknownZone", "orphanOverride", "danglingAvailabilityOwner"]) assert.ok(codes.includes(c), c);
  assert.ok(codes.includes("exdateTypeMismatch"));

  const booked = apply(state, [{ op: "createEvent", uid: "clash", event: { cal: "work", start: `20270106T091500@${C}`, dur: "PT1H", res: ["room-4b"] } }]);
  const b = calendarKit.verifyIntegrity(booked) as any;
  assert.equal(b.valid, true);
  assert.equal(b.resourceConflicts.count, 1);
  assert.deepEqual([b.resourceConflicts.pairs[0].a.uid, b.resourceConflicts.pairs[0].b.uid], ["clash", UID]);
  const anchor = b.resourceConflicts.horizon.anchor;
  assert.equal(anchor, "20270322T150000Z", "the latest start of a resource-booking series or override");
  assert.equal(b.resourceConflicts.horizon.from, `2026${"0321"}T000000Z`);
  assert.equal(CONFLICT_HORIZON_DAYS, 366);
  const cancelled = apply(booked, [{ op: "updateEvent", uid: "clash", scope: "series", patch: { status: "CANCELLED" } }]);
  assert.equal((calendarKit.verifyIntegrity(cancelled) as any).resourceConflicts.count, 0);
});

test("readCalendar: expand, freeBusy and paged exportIcs", () => {
  const s = apply(state, [
    { op: "createEvent", uid: "focus", event: { cal: "work", start: `20270106T100000@${C}`, dur: "PT1H", transp: "TRANSPARENT", org: "mailto:dev@example.com" } },
    { op: "createEvent", uid: "review", event: { cal: "work", start: `20270106T094500@${C}`, dur: "PT30M", att: [{ addr: "mailto:dev@example.com", ps: "ACCEPTED" }, { addr: "mailto:pm@example.com", ps: "DECLINED" }] } },
  ]);
  const w = { from: `20270106T000000@${C}`, to: `20270107T000000@${C}` };
  const ex = ok(readCalendar(s, { read: "expand", window: w })) as any;
  assert.deepEqual(ex.instances.map((i: { uid: string }) => i.uid), [UID, "review", "focus"]);
  const one = ok(readCalendar(s, { read: "expand", window: w, uids: ["focus"] })) as any;
  assert.equal(one.count, 1);
  const fb = ok(readCalendar(s, { read: "freeBusy", who: ["mailto:DEV@example.com", "mailto:pm@example.com", "room-4b"], window: w })) as any;
  assert.deepEqual(fb.busy[0].intervals, [{ from: "20270106T153000Z", to: "20270106T161500Z", type: "BUSY" }], "stand-up and review merge; the transparent focus block is free");
  assert.deepEqual(fb.busy[1].intervals, []);
  assert.deepEqual(fb.busy[2].intervals, [{ from: "20270106T153000Z", to: "20270106T160000Z", type: "BUSY" }]);
  const bad = readCalendar(s, { read: "freeBusy", who: [], window: w });
  assert.equal(!bad.ok && bad.code, "InvalidQuery");
  let many = s;
  for (let i = 0; i < 40; i++) many = apply(many, [{ op: "createEvent", uid: `p${String(i).padStart(2, "0")}`, event: { cal: "work", start: "20270201", title: "x".repeat(200) } }]);
  let after: string | undefined;
  let events = 0;
  for (let page = 0; page < 20; page++) {
    const p = ok(readCalendar(many, { read: "exportIcs", maxBytes: 4096, ...(after ? { after } : {}) }, { clockMs: inputs.clockMs })) as any;
    assert.ok(p.bytes <= 4096 || p.events === 1);
    events += p.events;
    if (!p.next) break;
    after = p.next;
  }
  assert.equal(events, Object.keys(many.events).length);
  const noClock = readCalendar(many, { read: "exportIcs" });
  assert.equal(!noClock.ok && noClock.code, "InvalidQuery");
});
