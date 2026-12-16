import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LIMITS } from "../src/index.ts";
import { LIMITS as BRAIN_LIMITS_AT_PIN } from "./brain-limits.ts";

const size = JSON.parse(readFileSync(new URL("../docs/size.json", import.meta.url), "utf8"));

test("the state budget leaves 1 MiB of headroom under Brain's whole-state cap", () => {
  assert.equal(size.brainStateCap, BRAIN_LIMITS_AT_PIN.maxDeltaBytes);
  assert.ok(LIMITS.maxStateBytes + 1024 * 1024 <= BRAIN_LIMITS_AT_PIN.maxDeltaBytes);
});

test("a typical calendar at maxEvents fits the state budget", () => {
  assert.ok(LIMITS.maxEvents * size.mix.bytesPerEvent <= LIMITS.maxStateBytes);
});

test("an .ics import fits in one Brain request", () => {
  assert.ok(LIMITS.maxIcsBytes + 16 * 1024 <= BRAIN_LIMITS_AT_PIN.maxRequestBytes);
});
