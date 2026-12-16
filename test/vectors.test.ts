import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const lines = (path: string) => read(path).trim().split("\n");
type Expanded = { id: string; instances: [string, string | null][]; complete: boolean; normalised: string[] };

const rfc = JSON.parse(read("vectors/rfc5545-rrule.json")).vectors as {
  id: string;
  rrule: string;
  listed: "complete" | "prefix";
  expect: string[];
  erratum?: { id: string; expect: string[] };
}[];
const rfcOut = new Map(lines("expected/rfc5545-rrule.jsonl").map((l) => [JSON.parse(l).id as string, JSON.parse(l) as Expanded]));
const OFFSETS: Record<string, number> = { EDT: -4, EST: -5 };

function fromLabel(entry: string): [string, string] {
  const [local = "", label = ""] = entry.split(" ");
  const offset = OFFSETS[label];
  assert.ok(offset !== undefined, entry);
  const ms = Date.UTC(+local.slice(0, 4), +local.slice(4, 6) - 1, +local.slice(6, 8), +local.slice(9, 11) - offset, +local.slice(11, 13), +local.slice(13, 15));
  return [local, new Date(ms).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z"];
}

test("all 42 RFC 5545 3.8.5.3 rules (plus erratum 3883) are transcribed", () => {
  assert.equal(rfc.length, 43);
  assert.equal(new Set(rfc.map((v) => v.id)).size, rfc.length);
});

test("the oracle reproduces every instance the RFC prints, with the EDT/EST offsets it states", () => {
  for (const vector of rfc) {
    const out = rfcOut.get(vector.id);
    assert.ok(out, vector.id);
    const expected = (vector.erratum?.expect ?? vector.expect).map(fromLabel);
    assert.deepEqual(out.instances, expected, vector.id);
    assert.equal(out.complete, vector.listed === "complete", vector.id);
    assert.deepEqual(out.normalised, [], vector.id);
  }
});

test("zone-transition expansions honour D1: COUNT is met with existing instances only", () => {
  const out = lines("expected/zones-expand.jsonl").map((l) => JSON.parse(l) as Expanded);
  assert.ok(out.length > 1000);
  let regenerated = 0;
  for (const v of out) {
    const count = v.id.endsWith("/daily") ? 5 : 3;
    assert.equal(v.instances.length, count, v.id);
    const utc = v.instances.map((i) => i[1] as string);
    assert.deepEqual([...utc].sort(), utc, v.id);
    if (v.normalised.includes("count-regenerated")) regenerated++;
    for (const note of v.normalised.filter((n) => n.startsWith("gap-dropped:"))) {
      assert.ok(!v.instances.some((i) => i[0] === note.slice("gap-dropped:".length)), v.id);
    }
  }
  assert.ok(regenerated > 500, `only ${regenerated} vectors exercised COUNT regeneration`);
});

test("zone-transition resolution covers every offset change from 1970 to 2050", () => {
  const manifest = JSON.parse(read("tzdb/manifest.json"));
  const rows = lines("expected/zones-resolve.tsv").filter((l) => !l.startsWith("#"));
  assert.ok(rows.length > 20_000);
  const zones = new Set<string>();
  for (const row of rows) {
    const [zone = "", shift = "", ...points] = row.split("\t");
    zones.add(zone);
    const at = Number(shift);
    assert.ok(at > 0 && at < Date.UTC(2051, 0, 1) / 1000, row);
    assert.equal(points.length, 4, row);
    const classes = points.map((p) => p.split(" ")[1]);
    assert.ok(classes[0] === "gap" || classes[0] === "overlap", row);
    assert.deepEqual(classes, [classes[0], classes[0], classes[0], "ok"], row);
  }
  assert.ok(zones.size > 200 && zones.size <= manifest.zones);
});
