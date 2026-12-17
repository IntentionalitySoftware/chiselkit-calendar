// Largest realistic import under maxIcsBytes, per export shape (deterministic; checked by verify).
// Run: node scripts/ics-measure.ts [--check]
import { readFileSync, writeFileSync } from "node:fs";
import { LIMITS, canonicalBytes, importIcs, utf8Length } from "../src/index.ts";
import { at, fail } from "./lib/common.ts";
import { CORPUS_CLOCK, fresh } from "./lib/ics-corpus.ts";
import { SHAPES, fill } from "./lib/ics-fill.ts";

const check = process.argv.includes("--check");
const result: Record<string, unknown> = {
  method: `Repeat the VEVENTs of the synthetic corpus files for each shape (fresh UIDs, content unchanged, calendar properties and VTIMEZONEs once) until the next whole series would pass maxIcsBytes (${LIMITS.maxIcsBytes} UTF-8 bytes), then importIcs into an empty calendar. State bytes are canonical JSON (Brain canonical()).`,
  limits: { maxIcsBytes: LIMITS.maxIcsBytes, maxEvents: LIMITS.maxEvents, maxStateBytes: LIMITS.maxStateBytes },
  shapes: {},
};
for (const shape of Object.keys(SHAPES) as (keyof typeof SHAPES)[]) {
  const { ics, series } = fill(shape, LIMITS.maxIcsBytes);
  const r = importIcs(fresh(), { cal: "corpus", ics }, { clockMs: CORPUS_CLOCK });
  if (!r.ok) fail(`${shape}: ${r.code} ${r.message}`);
  const stateBytes = canonicalBytes(r.value.state);
  (result.shapes as Record<string, unknown>)[shape] = {
    sources: SHAPES[shape],
    icsBytes: utf8Length(ics),
    series,
    overrides: r.value.report.overrides,
    stateBytes,
    stateBytesPerSeries: Math.round(stateBytes / series),
    icsBytesPerSeries: Math.round(utf8Length(ics) / series),
    shareOfMaxStateBytes: Number((stateBytes / LIMITS.maxStateBytes).toFixed(3)),
    shareOfMaxEvents: Number((series / LIMITS.maxEvents).toFixed(3)),
  };
}
const text = JSON.stringify(result, null, 2) + "\n";
const out = at("docs", "ics-size.json");
if (check) {
  if (readFileSync(out, "utf8") !== text) fail("docs/ics-size.json differs from a fresh measurement; run node scripts/ics-measure.ts");
  console.log("ics-measure: docs/ics-size.json reproduces");
} else {
  writeFileSync(out, text);
  console.log(text);
}
