import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS, calendarKit, canonicalBytes, canonicalJson, emptyState, expandAll, transitionEdits, utf8Length, type Change, type Edit, type Event, type State } from "../src/index.ts";
import { edits, state } from "./fixtures.ts";

const inputs = { clockMs: Date.UTC(2026, 11, 16, 12), seed: "1", timeZone: "UTC" };
const C = "America/Chicago";
const UID = "standup-1@example.com";

function apply(s: State, e: Edit[], diffLimit?: number) {
  const r = calendarKit.apply(s, e, inputs, diffLimit === undefined ? {} : { diffLimit });
  if (!r.ok) assert.fail(`${r.code}: ${r.message} ${JSON.stringify(r.details)}`);
  return r.value;
}
function refused(s: State, e: Edit[], code: string) {
  const before = canonicalJson(s);
  const r = calendarKit.apply(s, e, inputs);
  assert.equal(r.ok, false, "expected a refusal");
  assert.equal(!r.ok && r.code, code, !r.ok ? r.message : "");
  assert.equal(canonicalJson(s), before, "a refusal must leave the state unchanged");
  return r as Extract<typeof r, { ok: false }>;
}
function inverseRestores(s: State, e: Edit[]) {
  const r = apply(s, e);
  assert.ok(r.previous);
  const back = apply(r.state, r.previous);
  assert.equal(canonicalJson(back.state), canonicalJson(s));
  return r;
}
const times = (s: State, uid: string, from: string, to: string) => {
  const r = expandAll({ [uid]: s.events[uid] as Event }, { from, to }, s.zone);
  assert.ok(r.ok);
  return r.value.map((i) => `${i.recurrenceId}=>${i.start}`);
};

test("every edit in the vocabulary applies, reports its changes, and its inverse restores the state", () => {
  let s = state;
  for (const e of edits) {
    const r = inverseRestores(s, [e]);
    if (e.op !== "importIcs" || r.changes.length) assert.ok(r.changes.length > 0 || e.op === "restore", e.op);
    s = r.state;
  }
  assert.ok(calendarKit.verifyIntegrity(s));
});

test("the input state is never modified", () => {
  const before = canonicalJson(state);
  let s = state;
  for (const e of edits) s = apply(s, [e]).state;
  assert.equal(canonicalJson(state), before);
});

test("typed refusals leave the state unchanged", () => {
  refused(state, [{ op: "addCalendar", id: "work", calendar: { name: "x" } }], "DuplicateId");
  refused(state, [{ op: "createEvent", uid: UID, event: { cal: "work", start: "20270101" } }], "DuplicateId");
  refused(state, [{ op: "createEvent", uid: "n", event: { cal: "nope", start: "20270101" } }], "UnknownCalendar");
  refused(state, [{ op: "createEvent", uid: "n", event: { cal: "work", start: "20270101", res: ["room-z"] } }], "UnknownResource");
  refused(state, [{ op: "createEvent", uid: "n", event: { cal: "work", start: "20270101T100000@Mars/Olympus" } }], "InvalidZone");
  refused(state, [{ op: "createEvent", uid: "n", event: { cal: "work", start: `20270101T100000@${C}`, end: `20270101T090000@${C}` } }], "InvalidTime");
  refused(state, [{ op: "deleteEvent", uid: "nope" }], "UnknownEvent");
  refused(state, [{ op: "moveInstance", uid: UID, recurrenceId: `20270105T093000@${C}`, start: `20270105T100000@${C}` }], "UnknownInstance");
  refused(state, [{ op: "cancelInstance", uid: UID, recurrenceId: `20270315T093000@${C}` }], "UnknownInstance");
  refused(state, [{ op: "setCalendarZone", zone: "Mars/Olympus" }], "InvalidZone");
  refused(state, [{ op: "setAvailability", owner: "room-z", availability: { zone: C, windows: [] } }], "UnknownResource");
  refused(state, [{ op: "setAvailability", owner: "mailto:a@b.c", availability: { zone: C, windows: [{ days: ["MO"], from: "1700", to: "0900" }] } }], "InvalidTime");
  refused(state, [{ op: "importIcs", cal: "work", ics: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\nEND:VCALENDAR\r\n" }], "IcsParseError");
  const single = apply(state, [{ op: "createEvent", uid: "one", event: { cal: "work", start: `20270201T100000@${C}` } }]).state;
  const r = refused(single, [{ op: "cancelInstance", uid: "one", recurrenceId: `20270201T100000@${C}` }], "InvalidEdit");
  assert.equal(r.details?.reason, "notRecurring");
  refused(state, [{ op: "setCalendarZone" } as unknown as Edit], "InvalidEdit");
});

test("a batch is all-or-nothing and the failure names the edit index", () => {
  const r = refused(state, [{ op: "addCalendar", id: "home", calendar: { name: "Home" } }, { op: "deleteEvent", uid: "nope" }], "UnknownEvent");
  assert.equal(r.details?.index, 1);
});

test("CalendarTooLarge before Brain's ResultTooLarge: events and bytes", () => {
  let s = emptyState(C);
  s.cals.c = { name: "C" };
  const many: Edit[] = Array.from({ length: LIMITS.maxEvents + 1 }, (_, i) => ({ op: "createEvent", uid: `e${i}`, event: { cal: "c", start: "20270101" } }));
  const r = refused(s, many, "CalendarTooLarge");
  assert.deepEqual(r.details, { limit: "events", actual: LIMITS.maxEvents + 1, max: LIMITS.maxEvents });
  const desc = "x".repeat(LIMITS.maxTextLength);
  const big: Edit[] = Array.from({ length: Math.ceil(LIMITS.maxStateBytes / LIMITS.maxTextLength) + 1 }, (_, i) => ({ op: "createEvent", uid: `b${i}`, event: { cal: "c", start: "20270101", desc } }));
  const b = refused(s, big, "CalendarTooLarge");
  assert.equal(b.details?.limit, "bytes");
  // An over-limit state can still shrink.
  s = apply(s, big.slice(0, 300)).state;
  assert.ok(apply(s, [{ op: "deleteEvent", uid: "b0" }]).state);
});

test("canonicalBytes counts exactly what canonicalJson writes", () => {
  let s = state;
  for (const e of edits) {
    s = apply(s, [e]).state;
    assert.equal(canonicalBytes(s), utf8Length(canonicalJson(s)));
  }
  assert.equal(canonicalBytes({ a: "é😀", b: [1, null, true, { c: undefined, d: "\u0001" }] }), utf8Length(canonicalJson({ a: "é😀", b: [1, null, true, { c: undefined, d: "\u0001" }] })));
});

test("series start change moves RECURRENCE-IDs and EXDATEs with it; unmoved overrides move too", () => {
  const s = apply(state, [{ op: "updateEvent", uid: UID, scope: "instance", recurrenceId: `20270111T093000@${C}`, patch: { title: "Retro" } }]).state;
  const r = inverseRestores(s, [{ op: "updateEvent", uid: UID, scope: "series", patch: { start: `20270104T100000@${C}` } }]);
  const e = r.state.events[UID] as Event;
  assert.deepEqual(e.exdate, [`20270315T100000@${C}`]);
  assert.deepEqual(Object.keys(e.ov ?? {}).sort(), [`20270111T100000@${C}`, `20270322T100000@${C}`]);
  assert.equal(e.ov?.[`20270111T100000@${C}`]?.start, `20270111T100000@${C}`, "an override that was not moved follows the series");
  assert.equal(e.ov?.[`20270322T100000@${C}`]?.start, `20270322T100000@${C}`, "the stored override's time is the old 10:00 move");
  assert.deepEqual(times(r.state, UID, "20270315", "20270316"), []);
});

test("series field changes propagate into overrides that had the master's value (K1)", () => {
  const s = apply(state, [{ op: "updateEvent", uid: UID, scope: "instance", recurrenceId: `20270111T093000@${C}`, patch: { title: "Retro" } }]).state;
  const r = apply(s, [{ op: "updateEvent", uid: UID, scope: "series", patch: { title: "Daily sync", loc: "Room 7" } }]);
  const e = r.state.events[UID] as Event;
  assert.equal(e.ov?.[`20270111T093000@${C}`]?.title, "Retro");
  assert.equal(e.ov?.[`20270111T093000@${C}`]?.loc, "Room 7");
  assert.equal(e.ov?.[`20270322T093000@${C}`]?.title, "Team stand-up (late)");
});

test("instance edits create complete overrides and keep the instance length", () => {
  const r = inverseRestores(state, [{ op: "moveInstance", uid: UID, recurrenceId: `20270106T093000@${C}`, start: `20270106T140000@${C}` }]);
  const ov = (r.state.events[UID] as Event).ov?.[`20270106T093000@${C}`];
  assert.equal(ov?.title, "Team stand-up");
  assert.equal(ov?.dur, "PT30M");
  assert.deepEqual(times(r.state, UID, "20270106", "20270107"), [`20270106T093000@${C}=>20270106T140000@${C}`]);
  refused(state, [{ op: "moveInstance", uid: UID, recurrenceId: `20270106T093000@${C}`, start: "20270107" }], "InvalidTime");
  const allDay = apply(state, [{ op: "moveInstance", uid: UID, recurrenceId: `20270106T093000@${C}`, start: "20270107", end: "20270108" }]).state;
  assert.deepEqual(times(allDay, UID, "20270107", "20270108"), [`20270106T093000@${C}=>20270107`]);
  // A single event moves as a whole.
  const one = apply(state, [{ op: "createEvent", uid: "one", event: { cal: "work", start: `20270201T100000@${C}`, end: `20270201T110000@${C}` } }]).state;
  const moved = apply(one, [{ op: "moveInstance", uid: "one", recurrenceId: `20270201T100000@${C}`, start: `20270202T150000@${C}` }]).state.events.one as Event;
  assert.equal(moved.start, `20270202T150000@${C}`);
  assert.equal(moved.dur, "PT1H");
});

test("cancelInstance adds an EXDATE and drops a plain override", () => {
  const r = inverseRestores(state, [{ op: "cancelInstance", uid: UID, recurrenceId: `20270322T093000@${C}` }]);
  const e = r.state.events[UID] as Event;
  assert.deepEqual(e.exdate, [`20270315T093000@${C}`, `20270322T093000@${C}`]);
  assert.equal(e.ov, undefined);
  assert.deepEqual(times(r.state, UID, "20270322", "20270323"), []);
});

test("thisAndFollowing splits the series; the two halves cover the original instances", () => {
  const rid = `20270301T093000@${C}`;
  const r = inverseRestores(state, [{ op: "updateEvent", uid: UID, scope: "thisAndFollowing", recurrenceId: rid, patch: { title: "Stand-up v2" } }]);
  const tail = `${UID}_R20270301T093000`;
  assert.ok(r.state.events[tail]);
  assert.equal(r.state.events[tail]?.title, "Stand-up v2");
  assert.equal(r.state.events[UID]?.title, "Team stand-up");
  const all = (s: State) => {
    const x = expandAll(s.events, { from: "20270101", to: "20270601" }, C);
    assert.ok(x.ok);
    return x.value.map((i) => i.from).sort((a, b) => a - b);
  };
  assert.deepEqual(all(r.state), all(state));
  const created = r.changes.filter((c) => c.kind === "event" && c.change === "created");
  assert.equal(created.length, 1);
  // A split at the first instance is a series edit; a second split picks a fresh tail UID.
  const first = apply(state, [{ op: "updateEvent", uid: UID, scope: "thisAndFollowing", recurrenceId: `20270104T093000@${C}`, patch: { title: "All" } }]);
  assert.equal(Object.keys(first.state.events).length, 1);
  const taken = apply(state, [{ op: "createEvent", uid: tail, event: { cal: "work", start: "20270101" } }]).state;
  const again = apply(taken, [{ op: "updateEvent", uid: UID, scope: "thisAndFollowing", recurrenceId: rid, patch: {} }]);
  assert.ok(again.state.events[`${tail}-2`]);
});

test("setRecurrence drops exceptions that no longer name an instance (K3)", () => {
  const r = inverseRestores(state, [{ op: "setRecurrence", uid: UID, rrule: { freq: "WEEKLY", byday: ["TU"] } }]);
  const e = r.state.events[UID] as Event;
  assert.equal(e.ov, undefined);
  assert.equal(e.exdate, undefined);
  const keep = apply(state, [{ op: "setRecurrence", uid: UID, rrule: { freq: "WEEKLY", byday: ["MO"] } }]).state.events[UID] as Event;
  assert.ok(keep.ov?.[`20270322T093000@${C}`]);
  assert.deepEqual(keep.exdate, [`20270315T093000@${C}`]);
  const single = apply(state, [{ op: "setRecurrence", uid: UID, rrule: null }]).state.events[UID] as Event;
  assert.equal(single.ov, undefined);
});

test("affected windows: an instance edit names that instance; instances outside it are unchanged", () => {
  const r = apply(state, [{ op: "updateEvent", uid: UID, scope: "instance", recurrenceId: `20270111T093000@${C}`, patch: { title: "Retro" } }]);
  const c = r.changes[0] as Extract<Change, { kind: "event" }>;
  assert.ok(c.window && c.window.to);
  assert.ok(c.window.from <= "20270111T153000Z" && c.window.to >= "20270111T160000Z");
  assert.ok(c.window.from >= "20270110T000000Z" && c.window.to <= "20270113T000000Z");
  const series = apply(state, [{ op: "updateEvent", uid: UID, scope: "series", patch: { title: "x" } }]).changes[0] as Extract<Change, { kind: "event" }>;
  assert.deepEqual(series.window, { from: "20270104T153000Z", to: null });
  const single = apply(state, [{ op: "createEvent", uid: "one", event: { cal: "work", start: "20270201T100000Z", dur: "PT1H" } }]).changes[0] as Extract<Change, { kind: "event" }>;
  assert.ok(single.window && single.window.from <= "20270201T100000Z" && (single.window.to as string) >= "20270201T110000Z");
});

test("diffLimit flags truncation and domain counts describe the full change set", () => {
  const e: Edit[] = Array.from({ length: 5 }, (_, i) => ({ op: "createEvent", uid: `n${i}`, event: { cal: "work", start: "20270101" } }));
  const r = apply(state, e, 3);
  assert.equal(r.truncated, true);
  assert.equal(r.changes.length, 5, "the kit always returns the complete change array");
  assert.equal(r.counts?.eventsCreated, 5);
  assert.equal(r.counts?.changes, 5);
  assert.equal(apply(state, e, 5).truncated, undefined);
});

test("transitionEdits turns one state into another", () => {
  let s = state;
  for (const e of edits) s = apply(s, [e]).state;
  const t = transitionEdits(s, state);
  assert.equal(t.length, 1);
  assert.equal(canonicalJson(apply(s, t).state), canonicalJson(state));
  assert.deepEqual(transitionEdits(state, state), []);
});
