/**
 * .ics throughput (not part of verify: timings depend on the machine). Usage: npm run bench:ics
 * Inputs are the ~1 MB realistic files from scripts/lib/ics-fill.ts.
 */
import { LIMITS, decodeIcs, encodeUtf8, exportIcs, importIcs, parseIcs, utf8Length } from "../src/index.ts";
import { CORPUS_CLOCK, fresh } from "./lib/ics-corpus.ts";
import { SHAPES, fill } from "./lib/ics-fill.ts";

const ROUNDS = 7;
function best(fn: () => void): number {
  let min = Infinity;
  for (let i = 0; i < ROUNDS; i++) {
    const t = performance.now();
    fn();
    min = Math.min(min, performance.now() - t);
  }
  return min;
}
const rows: string[] = ["| Shape | Series | .ics bytes | decode bytes | parse | import (parse + limits) | export | export bytes |", "|---|---:|---:|---:|---:|---:|---:|---:|"];
const mbps = (bytes: number, ms: number) => `${((bytes / 1e6) / (ms / 1000)).toFixed(1)} MB/s`;
for (const shape of Object.keys(SHAPES) as (keyof typeof SHAPES)[]) {
  const { ics, series } = fill(shape, LIMITS.maxIcsBytes);
  const bytes = encodeUtf8(ics);
  const size = bytes.length;
  const tDecode = best(() => void decodeIcs(bytes));
  const tParse = best(() => {
    if (!parseIcs(ics, { clockMs: CORPUS_CLOCK }).ok) throw new Error("parse");
  });
  let state = fresh();
  const tImport = best(() => {
    const r = importIcs(fresh(), { cal: "corpus", ics }, { clockMs: CORPUS_CLOCK });
    if (!r.ok) throw new Error(r.message);
    state = r.value.state;
  });
  let out = "";
  const tExport = best(() => {
    const r = exportIcs(state, { cal: "corpus", clockMs: CORPUS_CLOCK, maxBytes: Infinity });
    if (!r.ok) throw new Error(r.message);
    out = r.value.ics;
  });
  const perSec = (ms: number) => `${Math.round(series / (ms / 1000)).toLocaleString("en-US")}/s`;
  rows.push(`| ${shape} | ${series} | ${size.toLocaleString("en-US")} | ${mbps(size, tDecode)} | ${mbps(size, tParse)}, ${perSec(tParse)} (${tParse.toFixed(1)} ms) | ${mbps(size, tImport)}, ${perSec(tImport)} (${tImport.toFixed(1)} ms) | ${mbps(utf8Length(out), tExport)}, ${perSec(tExport)} (${tExport.toFixed(1)} ms) | ${utf8Length(out).toLocaleString("en-US")} |`);
}
console.log(`Node ${process.version}, best of ${ROUNDS}\n`);
console.log(rows.join("\n"));
