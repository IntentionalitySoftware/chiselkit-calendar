import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { businessCorpus, kitAnswer, kitQuery } from "../scripts/lib/business-corpus.ts";
import { businessTime, type BusinessQuery } from "../src/index.ts";

// numpy busday_offset / busday_count answers for the seeded corpus (expected/business-days.jsonl, written by
// scripts/business-oracle.ts with the uv-locked oracle in oracle/business).
test("business-day math matches numpy busday_offset and busday_count on the seeded corpus", () => {
  const corpus = businessCorpus();
  const lines = readFileSync(new URL("../expected/business-days.jsonl", import.meta.url), "utf8").trim().split("\n");
  assert.equal(lines.length, corpus.length);
  const oracle = new Map(lines.map((l) => { const o = JSON.parse(l) as { id: string; value: string | number }; return [o.id, o.value] as const; }));
  const diffs: string[] = [];
  for (const c of corpus) {
    const r = businessTime(kitQuery(c) as BusinessQuery);
    const got = r.ok ? kitAnswer(c, r.value as never) : r.code;
    if (got !== oracle.get(c.id)) diffs.push(c.id + ": kit " + JSON.stringify(got) + ", numpy " + JSON.stringify(oracle.get(c.id)));
  }
  assert.deepEqual(diffs.slice(0, 10), []);
});
