import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canonicalJson, exportIcs, importIcs, utf8Length } from "../src/index.ts";
import { CORPUS_CLOCK, corpusFiles, fresh, roundTrip } from "../scripts/lib/ics-corpus.ts";

const files = corpusFiles();

test("the corpus covers Google, Outlook (Windows zones) and Apple shapes", () => {
  for (const f of ["google.ics", "outlook-desktop.ics", "outlook-web.ics", "apple.ics", "edge-cases.ics", "availability.ics"]) assert.ok(files.includes(f), f);
});

for (const file of files) {
  test(`corpus ${file}: export matches the committed export, and export -> import -> export is byte-exact`, () => {
    const { state, report, exported } = roundTrip(file);
    assert.equal(exported, readFileSync(new URL(`../expected/ics/${file}`, import.meta.url), "utf8"));
    assert.deepEqual(report.dropped, []);
    for (const line of exported.split("\r\n")) assert.ok(utf8Length(line) <= 75);
    const again = importIcs(fresh(), { cal: "corpus", ics: exported }, { clockMs: CORPUS_CLOCK });
    assert.ok(again.ok);
    assert.equal(canonicalJson(again.value.state), canonicalJson(state));
    const second = exportIcs(again.value.state, { cal: "corpus", clockMs: CORPUS_CLOCK });
    assert.ok(second.ok);
    assert.equal(second.value.ics, exported);
  });
}

test("Outlook Windows zone names map to IANA zones by rules", () => {
  const zones = Object.fromEntries([...roundTrip("outlook-desktop.ics").report.zones, ...roundTrip("outlook-web.ics").report.zones].map((z) => [z.tzid, z.zone]));
  assert.deepEqual(zones, {
    "AUS Eastern Standard Time": "Australia/Sydney",
    "Central Standard Time": "America/Chicago",
    "Eastern Standard Time": "America/New_York",
    "GMT Standard Time": "Europe/London",
    "India Standard Time": "Asia/Kolkata",
    "Tokyo Standard Time": "Asia/Tokyo",
    "W. Europe Standard Time": "Europe/Berlin",
    "(UTC-08:00) Pacific Time (US & Canada)": "America/Los_Angeles",
    "Customized Time Zone": "America/Denver",
    "Pacific Standard Time": "America/Los_Angeles",
    "Singapore Standard Time": "Asia/Singapore",
    "tzone://Microsoft/Utc": "Etc/UTC",
  });
});
