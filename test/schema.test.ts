import assert from "node:assert/strict";
import { test } from "node:test";
import { Change, Edit, Event, State, parseEdits, parseState } from "../src/index.ts";
import { edits, state, weekly } from "./fixtures.ts";

test("a realistic state parses and is plain JSON", () => {
  const parsed = parseState(state);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
});

test("every edit in the vocabulary has a valid example", () => {
  const ops = new Set(edits.map((e) => e.op));
  const vocabulary = Edit.options.map((o) => (o.shape.op as { value: string }).value);
  assert.deepEqual([...ops].sort(), [...vocabulary].sort());
  const parsed = parseEdits(edits);
  assert.ok(parsed.ok, JSON.stringify(parsed));
});

test("malformed values are refused with a typed error and a path", () => {
  const cases: [unknown, string][] = [
    [{ op: "updateEvent", uid: "a", scope: "instance", patch: {} }, "recurrenceId"],
    [{ op: "updateEvent", uid: "a", scope: "series", recurrenceId: "20270101", patch: {} }, "recurrenceId"],
    [{ op: "createEvent", uid: "a", event: { ...weekly, start: "2027-01-04 09:30" } }, "start"],
    [{ op: "createEvent", uid: "a", event: { ...weekly, end: "20270104T100000Z" } }, "DTEND and DURATION"],
    [{ op: "setRecurrence", uid: "a", rrule: { freq: "DAILY", count: 2, until: "20270101" } }, "COUNT and UNTIL"],
    [{ op: "setRecurrence", uid: "a", rrule: { freq: "DAILY", bymonthday: [0] } }, "0 is not allowed"],
    [{ op: "setCalendarZone", zone: "../etc/passwd" }, "zone"],
    [{ op: "renameEvent", uid: "a" }, "op"],
  ];
  for (const [edit, hint] of cases) {
    const parsed = parseEdits([edit]);
    assert.equal(parsed.ok, false, JSON.stringify(edit));
    assert.equal(!parsed.ok && parsed.code, "InvalidEdit");
    assert.match(JSON.stringify(!parsed.ok && parsed.details), new RegExp(hint), JSON.stringify(edit));
  }
});

test("state refuses unknown keys and wrong versions", () => {
  assert.equal(parseState({ ...state, v: 2 }).ok, false);
  assert.equal(parseState({ ...state, extra: 1 }).ok, false);
  assert.equal(State.safeParse({ ...state, events: { a: { ...weekly, instances: [] } } }).success, false);
});

test("changes carry the series after the edit and a bounded window", () => {
  const change = { kind: "event", uid: "standup-1@example.com", change: "updated", after: weekly, window: { from: "20270118T153000Z", to: null } };
  assert.ok(Change.safeParse(change).success);
  assert.ok(Event.safeParse(weekly).success);
});
