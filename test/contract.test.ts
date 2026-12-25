import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as C from "../contract/contract.ts";
import { ERRORS, LIMITS as SOURCE_LIMITS, METHODS } from "../contract/source.ts";
import { generate } from "../scripts/contract.ts";
import { ENGINE, ERROR_CODES, LIMITS, emptyState, type Change, type Edit, type Event, type State } from "../src/index.ts";

// Compile-time: the generated types and the kit's Zod-inferred types are assignable both ways.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameState: Same<State, C.State> = true;
const sameEdit: Same<Edit, C.Edit> = true;
const sameChange: Same<Change, C.Change> = true;
const sameEvent: Same<Event, C.Event> = true;
void [sameState, sameEdit, sameChange, sameEvent];

test("the contract identifies this release (engine, tzdb, Brain pin)", () => {
  const { ts } = generate();
  assert.equal(ts.length > 0, true);
  assert.equal(C.CONTRACT.engine, ENGINE.version);
  assert.equal(C.ENGINE, ENGINE.version);
  assert.equal(C.CONTRACT.brainCommit, ENGINE.brain);
  assert.equal(C.CONTRACT.tzdb, ENGINE.tzdb);
});

test("the contract publishes every kit error code, every limit and only EngineUnavailable as retryable", () => {
  for (const code of ERROR_CODES) assert.ok((C.ERROR_CODES as readonly string[]).includes(code), code);
  assert.deepEqual([...C.ERROR_CODES], Object.keys(ERRORS));
  assert.deepEqual([...C.RETRYABLE], ["EngineUnavailable"]);
  for (const [k, v] of Object.entries(LIMITS)) assert.equal((C.LIMITS as Record<string, unknown>)[k], v, k);
  assert.deepEqual(C.LIMITS, JSON.parse(JSON.stringify(SOURCE_LIMITS)));
});

test("the method table lists every Brain method the Worker exposes, the kit reads and migrate", () => {
  assert.deepEqual([...C.METHODS], Object.keys(METHODS));
  assert.deepEqual([...C.READ_METHODS], ["expand", "freeBusy", "findSlots", "exportIcs", "businessTime"]);
  assert.deepEqual([...C.WRITE_METHODS], ["create", "apply", "revertTo", "fork", "destroy", "migrate"]);
  for (const n of C.METHODS) {
    const defs = C.SCHEMAS.$defs as Record<string, unknown>;
    for (const part of ["input", "output"] as const) {
      const ref = (C.SCHEMAS.methods[n][part] as { $ref: string }).$ref.split("/").pop() as string;
      assert.ok(defs[ref], `${n} ${part} ${ref}`);
    }
  }
});

test("method inputs accept what the kit accepts", () => {
  assert.ok(METHODS.create.input.safeParse({ state: emptyState("America/Chicago") }).success);
  assert.ok(METHODS.apply.input.safeParse({ requestId: 1, edits: [{ op: "addCalendar", id: "work", calendar: { name: "Work" } }] }).success);
  assert.ok(METHODS.expand.input.safeParse({ window: { from: "20270101", to: "20270108" } }).success);
  assert.ok(!METHODS.expand.input.safeParse({ read: "expand", window: { from: "20270101", to: "20270108" } }).success);
  assert.ok(METHODS.findSlots.input.safeParse({ window: { from: "20270101", to: "20270108" }, duration: "PT1H", required: ["mailto:a@example.com"], at: "3" }).success);
});

test("CI checks out the Brain commit the release id names", () => {
  const workflow = readFileSync(new URL("../.github/workflows/verify.yml", import.meta.url), "utf8");
  assert.match(workflow, new RegExp(`BRAIN_SHA: ${ENGINE.brain}\\n`));
});
