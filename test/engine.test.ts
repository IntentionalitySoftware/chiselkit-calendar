import assert from "node:assert/strict";
import { test } from "node:test";
import { ENGINE, calendarKit, emptyState, readCalendar, type Edit, type State } from "../src/index.ts";
import { TZDB_VERSION } from "../src/tz/tzdb.generated.ts";

const inputs = { clockMs: 1_800_000_000_000, seed: "1", timeZone: "UTC" };
const event: Edit = { op: "createEvent", uid: "sync", event: { cal: "team", start: "20270104T090000@America/Sao_Paulo", dur: "PT30M", title: "Sync", rrule: { freq: "WEEKLY" } } };

function calendar(tzdb: string): State {
  const made = calendarKit.apply(emptyState("America/Chicago"), [{ op: "addCalendar", id: "team", calendar: { name: "Team" } }, event], inputs);
  assert.ok(made.ok);
  return { ...made.value.state, tzdb };
}

const mismatch = (r: { ok: boolean; code?: string; details?: unknown }) => {
  assert.equal(r.ok, false);
  assert.equal(r.code, "EngineMismatch");
  return r.details as { reason: string; migrate: unknown };
};

test("the engine id names the package, state format, tzdb and Brain commit", () => {
  assert.equal(ENGINE.version, `chiselkit-calendar/${ENGINE.package} state/${ENGINE.state} tzdb/${TZDB_VERSION} brain/${ENGINE.brain.slice(0, 7)}`);
  assert.equal(emptyState("UTC").tzdb, TZDB_VERSION);
});

test("an older tzdb is refused for edits and reads until the migrate edit moves it", () => {
  const old = calendar("2026e");
  const edit = mismatch(calendarKit.apply(old, [{ op: "deleteEvent", uid: "sync" }], inputs));
  assert.equal(edit.reason, "older");
  assert.deepEqual(edit.migrate, { op: "migrate", tzdb: TZDB_VERSION });
  assert.equal(mismatch(readCalendar(old, { read: "expand", window: { from: "20270101", to: "20270201" } })).reason, "older");
  assert.equal(mismatch(calendarKit.verifyIntegrity(old) as { ok: boolean }).reason, "older");

  const moved = calendarKit.apply(old, [{ op: "migrate", tzdb: TZDB_VERSION }], inputs);
  assert.ok(moved.ok);
  assert.equal(moved.value.state.tzdb, TZDB_VERSION);
  assert.deepEqual(moved.value.changes, [{ kind: "engine", from: "2026e", to: TZDB_VERSION, zones: ["America/Chicago", "America/Sao_Paulo"] }]);
  assert.deepEqual(moved.value.previous, [{ op: "restore", tzdb: "2026e" }]);
  const back = calendarKit.apply(moved.value.state, moved.value.previous ?? [], inputs);
  assert.ok(back.ok);
  assert.deepEqual(back.value.state, old);
  const batch = calendarKit.apply(old, [{ op: "migrate", tzdb: TZDB_VERSION }, { op: "deleteEvent", uid: "sync" }], inputs);
  assert.ok(batch.ok);
  assert.deepEqual(batch.value.state.events, {});
  assert.equal(mismatch(calendarKit.apply(old, [{ op: "deleteEvent", uid: "sync" }, { op: "migrate", tzdb: TZDB_VERSION }], inputs)).reason, "older");
});

test("migrate is only to this engine's tzdb, and a newer or unstamped calendar cannot be migrated", () => {
  const bad = calendarKit.apply(calendar("2026e"), [{ op: "migrate", tzdb: "2026a" }], inputs);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "InvalidEdit");
  const newer = calendar("2099z");
  for (const edits of [[{ op: "migrate", tzdb: TZDB_VERSION }], [{ op: "deleteEvent", uid: "sync" }]] as Edit[][]) {
    const d = mismatch(calendarKit.apply(newer, edits, inputs));
    assert.equal(d.reason, "newer");
    assert.equal(d.migrate, null);
  }
  const unstamped = calendar(TZDB_VERSION) as Partial<State>;
  delete unstamped.tzdb;
  const d = mismatch(calendarKit.apply(unstamped as State, [{ op: "migrate", tzdb: TZDB_VERSION }], inputs));
  assert.equal(d.reason, "state");
  assert.equal(d.migrate, null);
});

test("a current calendar is not gated and migrate on it is a no-op", () => {
  const cur = calendar(TZDB_VERSION);
  const r = calendarKit.apply(cur, [{ op: "migrate", tzdb: TZDB_VERSION }], inputs);
  assert.ok(r.ok);
  assert.deepEqual(r.value.changes, []);
  assert.ok(readCalendar(cur, { read: "expand", window: { from: "20270101", to: "20270201" } }).ok);
});
