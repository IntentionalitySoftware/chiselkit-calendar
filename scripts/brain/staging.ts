// The Cloudflare staging proof driver (proof/staging/). Nothing here talks to Cloudflare: wrangler deploys the
// built host (and dist/worker with --env staging), wrangler tail collects its logs, and proof/staging/README.md says how it was torn down.
//   node scripts/brain/staging.ts build <dir> <plan-json>   bundle the host Worker (scripts/brain/staging-host.ts) and its wrangler.json into <dir>
//   node scripts/brain/staging.ts local <dir>                the same harness against the local workerd test artifact (reference)
//   node scripts/brain/staging.ts report <dir>               read <dir>/host-tail.jsonl (+ calendar-tail.jsonl, evidence.json) and write proof/staging/staging.json
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { CONTRACT } from "../../contract/contract.ts";
import { ENGINE, calendarKit, canonicalBytes, type State } from "../../src/index.ts";
import { at, stableJson } from "../lib/common.ts";
import { TEAM_QUERIES, buildTeam } from "../lib/slots-team.ts";
import { artifactHost, NOW } from "./hosts.ts";
import { buildAtLimit, buildTypical, edit } from "./measure-lib.ts";
import { linkBrain } from "./pin.ts";
import { POOL } from "./staging-host.ts";
import { coldApply, coldRead, consumerRun, contexts, destroyAll, measureEdit, rpcChecks, setupMeasured, slots, stableJson as libStableJson, type Call, type Sample } from "./staging-lib.ts";

export const CALENDAR_NAME = "chiselkit-staging-calendar";
export const HOST_NAME = "chiselkit-staging-calendar-host";
const QUERIES = { findSlots: TEAM_QUERIES.findSlots, findSlotsAllRequired: TEAM_QUERIES.findSlotsAllRequired } as unknown as Record<string, Record<string, unknown>>;

function states(): Record<"typical" | "atLimit" | "team", State> {
  return { typical: buildTypical(), atLimit: buildAtLimit(), team: buildTeam() };
}

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] as number;
  return { n: s.length, median: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), min: +(s[0] as number).toFixed(1), max: +(s[s.length - 1] as number).toFixed(1) };
};
const okMs = (xs: Sample[]) => stats(xs.filter((x) => x.code === "ok").map((x) => x.ms));
const failures = (xs: Sample[]) => xs.filter((x) => x.code !== "ok").map((x) => x.code);

async function buildHost(dir: string, plan: string) {
  for (let i = 0; i < 200; i++) assert.deepEqual(measureEdit(i), edit(i), "staging-lib measureEdit differs from measure-lib edit");
  const s = states();
  const data = { typical: JSON.stringify(calendarKit.checkpoint(s.typical)), atLimit: JSON.stringify(calendarKit.checkpoint(s.atLimit)), team: JSON.stringify(calendarKit.checkpoint(s.team)), teamQueries: QUERIES };
  mkdirSync(dir, { recursive: true });
  await build({ entryPoints: [at("scripts", "brain", "staging-host.ts")], outfile: join(dir, "host.mjs"), bundle: true, format: "esm", platform: "browser", conditions: ["workerd", "worker", "browser"], target: "es2022", legalComments: "none", logLevel: "warning", define: { STAGING_DATA: JSON.stringify(data) } });
  const config = {
    name: HOST_NAME,
    main: "host.mjs",
    compatibility_date: "2026-11-01",
    workers_dev: false,
    preview_urls: false,
    no_bundle: true,
    rules: [{ type: "ESModule", globs: ["**/*.mjs"] }],
    services: [
      { binding: "CALENDAR", service: CALENDAR_NAME, entrypoint: "Calendars" },
      { binding: "CALENDAR_DEFAULT", service: CALENDAR_NAME },
    ],
    triggers: { crons: ["* * * * *"] },
    vars: { PLAN: plan },
    observability: { enabled: false },
  };
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config, null, 2) + "\n");
  const sizes = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, { stateBytes: canonicalBytes(v), events: Object.keys(v.events).length }]));
  writeFileSync(join(dir, "states.json"), JSON.stringify(sizes, null, 2) + "\n");
  console.log(`staging build: ${dir}/host.mjs (${readFileSync(join(dir, "host.mjs")).length} bytes), ${JSON.stringify(sizes)}`);
}

const standalone = () => JSON.parse(readFileSync(at("proof", "consumer", "standalone.json"), "utf8")) as { script: { sha256: string }; result: Record<string, any> };

/** Byte comparison of each part of a consumer run with the committed standalone result. */
function parity(result: Record<string, any>) {
  const S = standalone().result;
  const parts: Record<string, boolean> = {};
  for (const key of ["created", "steps", "reads", "roundTrip"]) parts[key] = libStableJson(result[key]) === stableJson(S[key]);
  parts.finalDigest = result.final?.digest === S.final.digest;
  for (const [i, r] of (S.reads as { read: string }[]).entries()) parts[`reads.${r.read}`] = libStableJson(result.reads?.[i]) === stableJson(S.reads[i]);
  for (const [i, st] of (S.steps as { name: string }[]).entries()) parts[`steps[${i}].digest`] = result.steps?.[i]?.digest === (S.steps[i] as { digest?: string }).digest;
  return { equal: Object.values(parts).every(Boolean), parts, finalDigest: S.final.digest };
}

async function local(dir: string) {
  const call = (h: Awaited<ReturnType<typeof artifactHost>>): Call => (m, i, c) => h.call(m, i, c as never);
  const ctx = contexts(() => NOW);
  mkdirSync(dir, { recursive: true });
  const ph = await artifactHost(join(dir, "parity"), "staging");
  let parityOut: unknown;
  try {
    const run = await consumerRun(call(ph), ctx, "local");
    const checks = await rpcChecks(call(ph), ctx, "local", run);
    const destroyed = await destroyAll(call(ph), ctx, run.artifacts);
    parityOut = { parity: parity(run.result), run: { head: run.head, revisionClockExport: run.revisionClockExport }, checks, destroyed };
  } finally {
    await ph.stop();
  }
  const s = states();
  const mh = await artifactHost(join(dir, "measure"), "staging");
  const measure: Record<string, unknown> = {};
  try {
    for (const size of ["typical", "atLimit"] as const) {
      const json = JSON.stringify(calendarKit.checkpoint(s[size]));
      const setupR = await setupMeasured(call(mh), ctx, `local-${size}-r`, json);
      const setupW = await setupMeasured(call(mh), ctx, `local-${size}-w`, json);
      const reads = [];
      const applies = [];
      for (let k = 0; k < 10; k++) {
        await mh.restart();
        reads.push(await coldRead(call(mh), ctx, `local-${size}-r`));
        await mh.restart();
        applies.push(await coldApply(call(mh), ctx, `local-${size}-w`, k));
      }
      measure[size] = summarize([setupR, setupW], reads, applies);
    }
    const team = JSON.stringify(calendarKit.checkpoint(s.team));
    const created = await call(mh)("create", { state: JSON.parse(team) }, ctx("local-team"));
    assert.ok(created.ok);
    const runs = [];
    for (let k = 0; k < 10; k++) {
      await mh.restart();
      runs.push(await slots(call(mh), ctx, "local-team", QUERIES));
    }
    measure.team = summarizeSlots(runs);
  } finally {
    await mh.stop();
  }
  writeFileSync(join(dir, "local.json"), JSON.stringify({ parity: parityOut, measure }, null, 2) + "\n");
  console.log(JSON.stringify((parityOut as { parity: unknown }).parity));
  console.log(JSON.stringify(measure, null, 1).slice(0, 4000));
}

type Setup = Awaited<ReturnType<typeof setupMeasured>>;
type Cold = { cold: Sample; warm: Sample };
function summarize(setups: Setup[], reads: Cold[], applies: Cold[]) {
  return {
    createMs: okMs(setups.map((x) => x.create)),
    headRpcMs: okMs(setups.flatMap((x) => x.heads)),
    applyMs: okMs(setups.flatMap((x) => x.applies)),
    readMs: okMs(setups.flatMap((x) => x.reads)),
    verifyIntegrityMs: okMs(setups.flatMap((x) => x.verifies)),
    headTx: [...new Set(setups.map((x) => x.headTx))],
    coldOpen: { firstReadMs: okMs(reads.map((x) => x.cold)), firstApplyMs: okMs(applies.map((x) => x.cold)), warmReadMs: okMs(reads.map((x) => x.warm)), warmApplyMs: okMs(applies.map((x) => x.warm)) },
    failures: [...setups.flatMap((x) => [x.create, ...x.heads, ...x.applies, ...x.reads, ...x.verifies]), ...reads.flatMap((x) => [x.cold, x.warm]), ...applies.flatMap((x) => [x.cold, x.warm])].filter((x) => x.code !== "ok").map((x) => x.code),
  };
}
function summarizeSlots(runs: Awaited<ReturnType<typeof slots>>[]) {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(QUERIES)) {
    const rs = runs.map((r) => r[name]!);
    out[name] = { firstMs: okMs(rs.map((r) => r.cold)), warmMs: okMs(rs.flatMap((r) => r.warm)), results: [...new Set(rs.map((r) => r.results))], sha256: [...new Set(rs.map((r) => r.sha256))], failures: failures(rs.flatMap((r) => [r.cold, ...r.warm])) };
  }
  out.firstQueryIsCold = "findSlots";
  return out;
}

if (import.meta.main) {
  linkBrain();
  const [cmd, dir, plan] = process.argv.slice(2);
  assert.ok(dir, "usage: staging.ts build|local|report <dir> [plan]");
  if (cmd === "build") await buildHost(dir, plan ?? (() => { throw new Error("build needs a plan"); })());
  else if (cmd === "local") await local(dir);
  else if (cmd === "report") (await import("./staging-report.ts")).report(dir, { parity, summarize, summarizeSlots, POOL, engine: ENGINE.version, contractEngine: CONTRACT.engine });
  else throw new Error("unknown command " + cmd);
}
