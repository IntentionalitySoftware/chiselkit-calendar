import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const dir = new URL("../vendor/brain-types/", import.meta.url);

test("vendored Brain types match their pinned SHA-256", () => {
  const sums = readFileSync(new URL("SHA256SUMS", dir), "utf8").trim().split("\n");
  assert.equal(sums.length, 2);
  for (const line of sums) {
    const [hash, name] = line.split(/\s+/);
    const actual = createHash("sha256").update(readFileSync(new URL(name as string, dir))).digest("hex");
    assert.equal(actual, hash, name);
  }
});
