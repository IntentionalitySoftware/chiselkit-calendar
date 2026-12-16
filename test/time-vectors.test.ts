import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { getZone, localSeconds, resolveLocal, type Disambiguation } from "../src/index.ts";

type Point = { zone: string; shift: number; local: string; class: string; utcOffset: number; offsets: number[] };

const points: Point[] = [];
for (const row of readFileSync(new URL("../expected/zones-resolve.tsv", import.meta.url), "utf8").trim().split("\n")) {
  if (row.startsWith("#")) continue;
  const [zone = "", shift = "", ...cells] = row.split("\t");
  for (const cell of cells) {
    const [local = "", cls = "", off = "", pair] = cell.split(" ");
    points.push({ zone, shift: Number(shift), local, class: cls, utcOffset: Number(off), offsets: pair ? pair.split(",").map(Number) : [] });
  }
}

const wall = (s: string) =>
  localSeconds({ year: +s.slice(0, 4), month: +s.slice(4, 6), day: +s.slice(6, 8), hour: +s.slice(9, 11), minute: +s.slice(11, 13), second: +s.slice(13, 15) });

function diffs(mode: Disambiguation): string[] {
  const out: string[] = [];
  for (const p of points) {
    const local = wall(p.local);
    const r = resolveLocal(p.zone, local, mode);
    const fast = getZone(p.zone)!.instant(local, mode);
    const id = `${p.zone}@${p.shift} ${p.local} [${mode}]`;
    let expected: string;
    if (p.class === "gap" && mode !== "compatible") expected = mode === "skip" ? "nonexistent" : "InvalidTime:nonexistent";
    else if (p.class === "overlap" && mode === "reject") expected = `InvalidTime:ambiguous ${p.offsets.join(",")}`;
    else expected = `${p.class} ${local - p.utcOffset} ${p.utcOffset}`;
    let actual: string;
    if (!r.ok) actual = `${r.code}:${r.details?.reason} ${(r.details?.offsets as number[] | undefined)?.join(",") ?? ""}`.trim();
    else if (r.value.kind === "nonexistent") actual = "nonexistent";
    else actual = `${r.value.class} ${r.value.instant} ${r.value.offset}`;
    if (actual.startsWith("InvalidTime:nonexistent")) actual = "InvalidTime:nonexistent";
    const fastExpected = expected.includes(":") || expected === "nonexistent" ? NaN : local - p.utcOffset;
    if (actual !== expected) out.push(`${id}: expected ${expected}, got ${actual}`);
    else if (!Object.is(fast, fastExpected)) out.push(`${id}: fast path gave ${fast}, expected ${fastExpected}`);
  }
  return out;
}

test("the oracle's 83,352 time-resolution vectors are all present", () => {
  assert.equal(points.length, 83_352);
  const counts = { gap: 0, overlap: 0, ok: 0 } as Record<string, number>;
  for (const p of points) counts[p.class]!++;
  assert.deepEqual(counts, { gap: 31_308, overlap: 31_206, ok: 20_838 });
});

for (const mode of ["compatible", "skip", "reject"] as const) {
  test(`zero diffs against the locked oracle: ${mode}`, () => {
    const found = diffs(mode);
    assert.deepEqual(found.slice(0, 20), [], `${found.length} diffs`);
  });
}
