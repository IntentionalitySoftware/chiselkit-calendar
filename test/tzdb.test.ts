import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ENGINE, TZDB_VERSION, canonicalZoneName, linkNames, zoneData, zoneNames } from "../src/index.ts";

const manifest = JSON.parse(readFileSync(new URL("../tzdb/manifest.json", import.meta.url), "utf8"));
const pin = JSON.parse(readFileSync(new URL("../tzdb/pin.json", import.meta.url), "utf8"));

test("the committed table is the manifest's build of the pinned release", () => {
  const table = readFileSync(new URL("../src/tz/tzdb.generated.ts", import.meta.url));
  assert.equal(createHash("sha256").update(table).digest("hex"), manifest.table.sha256);
  assert.equal(TZDB_VERSION, pin.version);
  assert.equal(manifest.version, pin.version);
  assert.equal(ENGINE.tzdb, pin.version);
  assert.deepEqual(manifest.inputs, pin.files);
});

test("every zone decodes and every link resolves to a zone", () => {
  assert.equal(zoneNames().length, manifest.zones);
  assert.equal(linkNames().length, manifest.links);
  let transitions = 0;
  for (const name of zoneNames()) {
    const zone = zoneData(name);
    assert.ok(zone, name);
    assert.equal(zone.transitions.length, zone.typeIndex.length, name);
    for (let i = 1; i < zone.transitions.length; i++) assert.ok((zone.transitions[i] as number) > (zone.transitions[i - 1] as number), name);
    for (const t of zone.typeIndex) assert.ok(t < zone.types.length, name);
    transitions += zone.transitions.length;
  }
  assert.equal(transitions, manifest.transitions);
  for (const link of linkNames()) assert.ok(zoneNames().includes(canonicalZoneName(link) as string), link);
});

test("spot checks against known rules", () => {
  assert.equal(canonicalZoneName("US/Central"), "America/Chicago");
  assert.equal(zoneData("America/Chicago")?.footer, "CST6CDT,M3.2.0,M11.1.0");
  assert.equal(zoneData("Asia/Kolkata")?.footer, "IST-5:30");
  assert.equal(canonicalZoneName("Mars/Olympus_Mons"), undefined);
  assert.equal(canonicalZoneName("toString"), undefined);
});
