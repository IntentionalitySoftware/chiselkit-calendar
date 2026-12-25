// Differential gate for business-day math against numpy busday_offset / busday_count (oracle/business,
// locked with uv). The seeded corpus (scripts/lib/business-corpus.ts) is answered by numpy and by the kit;
// the oracle's answers are committed as expected/business-days.jsonl, which test/business-oracle.test.ts
// replays without Python. Run: node scripts/business-oracle.ts [--check]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { businessTime, type BusinessQuery } from "../src/business.ts";
import { at, fail } from "./lib/common.ts";
import { businessCorpus, kitAnswer, kitQuery } from "./lib/business-corpus.ts";

const check = process.argv.includes("--check");
const cache = at(".cache", "business");
mkdirSync(cache, { recursive: true });
const corpus = businessCorpus();
const input = join(cache, "oracle-in.jsonl");
const output = join(cache, "oracle-out.jsonl");
writeFileSync(input, corpus.map((c) => JSON.stringify({ id: c.id, op: c.op, weekmask: c.weekmask, holidays: c.holidays, date: c.date, days: c.days, from: c.from, to: c.to, inclusive: c.inclusive })).join("\n") + "\n");
execFileSync("uv", ["run", "--project", at("oracle", "business"), "--frozen", "--quiet", "python", "-I", at("oracle", "business", "business_oracle.py"), input, output], { stdio: "inherit" });
const answers = readFileSync(output, "utf8");

const problems: string[] = [];
const expectedPath = at("expected", "business-days.jsonl");
if (check) {
  let committed = "";
  try {
    committed = readFileSync(expectedPath, "utf8");
  } catch {}
  if (committed !== answers) problems.push("expected/business-days.jsonl differs from a fresh oracle run; run node scripts/business-oracle.ts");
} else writeFileSync(expectedPath, answers);

const oracle = new Map(answers.trim().split("\n").map((l) => { const o = JSON.parse(l) as { id: string; value: string | number }; return [o.id, o.value] as const; }));
let diffs = 0;
for (const c of corpus) {
  const r = businessTime(kitQuery(c) as BusinessQuery);
  const got = r.ok ? kitAnswer(c, r.value as never) : r.code;
  if (got !== oracle.get(c.id)) {
    diffs++;
    if (diffs <= 10) problems.push(c.id + " " + JSON.stringify({ zone: c.zone, weekmask: c.weekmask, via: c.via, date: c.date, days: c.days, from: c.from, to: c.to, inclusive: c.inclusive }) + ": kit " + JSON.stringify(got) + ", numpy " + JSON.stringify(oracle.get(c.id)));
  }
}
if (problems.length) fail(problems.join("\n") + (diffs > 10 ? "\n... " + diffs + " differences" : ""));
const counts = { offset: corpus.filter((c) => c.op === "offset").length, count: corpus.filter((c) => c.op === "count").length };
console.log("business oracle: " + corpus.length + " cases (" + counts.offset + " addBusinessDays, " + counts.count + " businessDaysBetween) match numpy busday_offset/busday_count; 0 differences" + (check ? " (expected unchanged)" : " (written)"));
