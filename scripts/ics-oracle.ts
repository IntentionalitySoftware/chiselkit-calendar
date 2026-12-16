// Round-trip gate against the locked icalendar oracle: every corpus file is imported and exported by
// the kit (expected/ics/<file>), then oracle/ics_oracle.py parses the original and the export with
// icalendar 7.3.3 and compares them semantically, and checks every exported VTIMEZONE against the
// pinned tzdb. Run: node scripts/ics-oracle.ts [--check]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { at, fail, readJson } from "./lib/common.ts";
import { corpusFiles, roundTrip } from "./lib/ics-corpus.ts";
import { buildTzdb } from "./lib/tzdb-build.ts";

const check = process.argv.includes("--check");
const built = await buildTzdb();
const manifest = readJson<{ tzif: { treeSha256: string } }>(at("tzdb", "manifest.json"));
const cache = at(".cache", "ics");
const expectedDir = at("expected", "ics");
mkdirSync(cache, { recursive: true });
mkdirSync(expectedDir, { recursive: true });

// The oracle's own self-tests (it must tell equal files from edited ones) run first.
execFileSync(
  "uv",
  ["run", "--project", at("oracle"), "--frozen", "--quiet", "python", "-I", at("oracle", "test_ics_oracle.py"), built.slim, manifest.tzif.treeSha256],
  { stdio: "inherit" },
);

const problems: string[] = [];
const inputs: string[] = [];
for (const file of corpusFiles()) {
  const { exported } = roundTrip(file);
  const committed = join(expectedDir, file);
  if (check) {
    let previous = "";
    try {
      previous = readFileSync(committed, "utf8");
    } catch {}
    if (previous !== exported) problems.push(`expected/ics/${file} differs from a fresh export`);
  } else writeFileSync(committed, exported);
  const path = join(cache, file);
  writeFileSync(path, exported);
  inputs.push(JSON.stringify({ id: file, original: at("vectors", "ics", file), exported: path }));
}
const input = join(cache, "oracle-in.jsonl");
const output = join(cache, "oracle-out.jsonl");
writeFileSync(input, inputs.join("\n") + "\n");
execFileSync(
  "uv",
  ["run", "--project", at("oracle"), "--frozen", "--quiet", "python", "-I", at("oracle", "ics_oracle.py"), "--tzdir", built.slim, "--tzsha", manifest.tzif.treeSha256, input, output],
  { stdio: "inherit" },
);
const lines = readFileSync(output, "utf8").trim().split("\n");
const counts: Record<string, number> = {};
for (const line of lines) {
  const r = JSON.parse(line) as { id: string; match: boolean; diffs: string[]; counts: Record<string, number>; zones: { checked: string[]; mismatches: unknown[] } };
  if (!r.match) problems.push(`${r.id}: the export does not match the original semantically:\n  ${r.diffs.slice(0, 10).join("\n  ")}`);
  if (r.zones.mismatches.length) problems.push(`${r.id}: exported VTIMEZONE offsets differ from tzdb: ${JSON.stringify(r.zones.mismatches.slice(0, 3))}`);
  for (const [k, v] of Object.entries(r.counts)) counts[k] = (counts[k] ?? 0) + v;
  counts.zonesChecked = (counts.zonesChecked ?? 0) + r.zones.checked.length;
}
const text = lines.join("\n") + "\n";
const lockedPath = at("expected", "ics-oracle.jsonl");
if (check) {
  let previous = "";
  try {
    previous = readFileSync(lockedPath, "utf8");
  } catch {}
  if (previous !== text) problems.push("expected/ics-oracle.jsonl differs from a fresh oracle run");
} else writeFileSync(lockedPath, text);
if (problems.length) fail(problems.join("\n") + "\nics-oracle: FAILED (run npm run ics:oracle after an intentional change and review the diff)");
console.log(`ics-oracle: ${lines.length} corpus files match icalendar 7.3.3 semantically; ${JSON.stringify(counts)} ${check ? "(committed outputs reproduce)" : "(written)"}`);
