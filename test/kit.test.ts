import assert from "node:assert/strict";
import { test } from "node:test";
import type { Json, Kit } from "../vendor/brain-types/types.ts";
import { ENGINE, calendarKit, emptyState, type Change, type Edit, type State } from "../src/index.ts";

// Brain's structural Kit, with the calendar's concrete types.
const asKit: Kit<State, Edit, Change[], State, Edit[] | null> = calendarKit;

// Same generic constraints as Brain's jsonBackend(kit) at 34a48eb (src/runtime.ts): the kit must be
// usable by the default JSON backend, so state, edits, changes and inverse must all be JSON.
function jsonBackendAccepts<S, E extends Json, C extends Json[], P extends Json, I extends Json[] | null>(kit: Kit<S, E, C, P, I>) {
  return kit;
}
jsonBackendAccepts(calendarKit);

const inputs = { clockMs: 1_800_000_000_000, seed: "1", timeZone: "UTC" };

test("the kit reports an engine version that names the tzdb release", () => {
  assert.equal(asKit.version, ENGINE.version);
  assert.match(asKit.version, /tzdb\/2026f/);
});

test("checkpoint and restore are detached copies", () => {
  const state = emptyState("America/Chicago");
  const checkpoint = calendarKit.checkpoint(state);
  checkpoint.zone = "Europe/London";
  assert.equal(state.zone, "America/Chicago");
  const restored = calendarKit.restore(checkpoint);
  restored.cals.a = { name: "A" };
  assert.deepEqual(checkpoint.cals, {});
});

test("P0 apply refuses valid edits as Unsupported and invalid edits as InvalidEdit", () => {
  const state = emptyState("UTC");
  const valid = calendarKit.apply(state, [{ op: "setCalendarZone", zone: "Europe/Paris" }], inputs);
  assert.equal(valid.ok, false);
  assert.equal(!valid.ok && valid.code, "Unsupported");
  const invalid = calendarKit.apply(state, [{ op: "setCalendarZone" } as unknown as Edit], inputs);
  assert.equal(!invalid.ok && invalid.code, "InvalidEdit");
  assert.deepEqual(state, emptyState("UTC"));
});
