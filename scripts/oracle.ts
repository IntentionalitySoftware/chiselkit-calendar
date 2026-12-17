import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { at, fail, readJson, stableLine } from "./lib/common.ts";
import { ruleVectors, setVectors, type RecurSeed } from "./lib/recur-corpus.ts";
import { buildTzdb } from "./lib/tzdb-build.ts";

type RfcFile = { vectors: { id: string; zone: string; dtstart: string; rrule: string; exdate?: string[]; listed: string; expect: string[] }[] };
type Resolved = { id: string; class: string; offsets: number[]; utc: string; utcOffset: number };

const check = process.argv.includes("--check");
const built = await buildTzdb();
const manifest = readJson<{ tzif: { treeSha256: string } }>(at("tzdb", "manifest.json"));
execFileSync(process.execPath, [at("scripts", "vectors.ts")], { stdio: "inherit" });

const cache = at(".cache", "vectors");
mkdirSync(cache, { recursive: true });
const rfc = readJson<RfcFile>(at("vectors", "rfc5545-rrule.json"));
writeFileSync(
  join(cache, "rfc5545-rrule.jsonl"),
  rfc.vectors
    .map((v) =>
      stableLine({
        id: v.id,
        kind: "expand",
        zone: v.zone,
        dtstart: v.dtstart,
        rrule: v.rrule,
        ...(v.exdate ? { exdate: v.exdate } : {}),
        ...(v.listed === "prefix" ? { take: v.expect.length } : {}),
      }),
    )
    .join("\n") + "\n",
);

const recurSeed = readJson<RecurSeed>(at("vectors", "recur", "seed.json"));
const rules = ruleVectors(recurSeed);
const sets = setVectors(recurSeed);
writeFileSync(join(cache, "recur-rules.jsonl"), rules.map(stableLine).join("\n") + "\n");
writeFileSync(join(cache, "recur-sets.jsonl"), sets.map(stableLine).join("\n") + "\n");

function runOracle(name: string): string[] {
  const input = join(cache, `${name}.jsonl`);
  const output = join(cache, `${name}.out.jsonl`);
  execFileSync(
    "uv",
    ["run", "--project", at("oracle"), "--frozen", "--quiet", "python", "-I", at("oracle", "oracle.py"),
      "--tzdir", built.slim, "--tzsha", manifest.tzif.treeSha256, input, output],
    { stdio: "inherit" },
  );
  return readFileSync(output, "utf8").trim().split("\n");
}

execFileSync(
  "uv",
  ["run", "--project", at("oracle"), "--frozen", "--quiet", "python", "-I", at("oracle", "test_adapter.py"), built.slim, manifest.tzif.treeSha256],
  { stdio: "inherit" },
);

const outputs: Record<string, string> = {};
outputs["rfc5545-rrule.jsonl"] = runOracle("rfc5545-rrule").join("\n") + "\n";
outputs["zones-expand.jsonl"] = runOracle("zones-expand").join("\n") + "\n";
outputs["recur-rules.jsonl"] = runOracle("recur-rules").join("\n") + "\n";
outputs["recur-sets.jsonl"] = runOracle("recur-sets").join("\n") + "\n";

const inputs = readFileSync(join(cache, "zones-resolve.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { id: string; zone: string; local: string; expectClass: string });
const resolved = runOracle("zones-resolve").map((l) => JSON.parse(l) as Resolved);
const rows = new Map<string, string[]>();
inputs.forEach((input, i) => {
  const out = resolved[i] as Resolved;
  if (out.id !== input.id) fail(`oracle output out of order at ${input.id}`);
  if (out.class !== input.expectClass) {
    fail(`${input.id}: zic transitions say ${input.expectClass}, zoneinfo says ${out.class}`);
  }
  const key = input.id.slice(0, input.id.lastIndexOf("/"));
  const row = rows.get(key) ?? [input.zone, input.id.slice(input.zone.length + 1, input.id.lastIndexOf("/"))];
  row.push(`${input.local} ${out.class} ${out.utcOffset}${out.offsets.length === 2 ? ` ${out.offsets.join(",")}` : ""}`);
  rows.set(key, row);
});
outputs["zones-resolve.tsv"] =
  "# zone\tshift (UTC epoch seconds)\tstart\tinside\tlast\tafter; each point is: local class utcOffset [first,second offsets when overlap]\n" +
  [...rows.values()].map((r) => r.join("\t")).join("\n") +
  "\n";

const dir = at("expected");
mkdirSync(dir, { recursive: true });
let stale = false;
for (const [name, text] of Object.entries(outputs)) {
  const path = join(dir, name);
  if (check) {
    let committed = "";
    try {
      committed = readFileSync(path, "utf8");
    } catch {}
    if (committed !== text) {
      console.error(`${path} differs from a fresh oracle run`);
      stale = true;
    }
  } else writeFileSync(path, text);
}
if (stale) fail("oracle outputs are stale; run npm run oracle and review the diff");
console.log(`oracle: recur-rules=${rules.length} recur-sets=${sets.length}`);
console.log(`oracle: rfc=${rfc.vectors.length} zones-expand=${outputs["zones-expand.jsonl"]?.trim().split("\n").length} zones-resolve=${inputs.length} (${rows.size} shifts) ${check ? "match committed outputs" : "written"}`);
