// npm run measure:slots: freeBusy and findSlots latency and heap on a team artifact near maxEvents
// (scripts/lib/slots-team.ts: 10 people in three zones, 3 rooms, about 3,960 series), in Node and in a private
// workerd isolate. Latency is wall-clock from the calling process (workerd freezes timers inside a request),
// so the workerd figures include about 0.2 ms of local HTTP. The heap floor is the smallest V8 old-space cap
// (--max-old-space-size, MiB) under which loading the state and running every query succeeds; the state-only
// floor is the same search without the queries. Writes docs/slots-measure.json (not part of verify).
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { build } from "esbuild";
import { ENGINE, LIMITS, canonicalBytes, readCalendar, type State } from "../src/index.ts";
import { TEAM_QUERIES, buildTeam } from "./lib/slots-team.ts";
import { at, stableJson } from "./lib/common.ts";

const C = "America/Chicago";
const QUERIES: Record<string, object> = {
  ...TEAM_QUERIES,
  freeBusyYear: { ...TEAM_QUERIES.freeBusy, window: { from: `20270101T000000@${C}`, to: `20280101T000000@${C}` } },
  freeBusyYearMaxParticipants: { ...TEAM_QUERIES.freeBusy, who: [...TEAM_QUERIES.freeBusy.who, ...Array.from({ length: LIMITS.maxQueryParticipants - 13 }, (_, i) => `mailto:guest${i}@acme.example`)], window: { from: `20270101T000000@${C}`, to: `20280101T000000@${C}` } },
  findSlotsMaxWindow: { ...TEAM_QUERIES.findSlots, window: { from: `20270301T000000@${C}`, to: `20270601T000000@${C}` }, step: "PT5M", maxResults: LIMITS.maxSlotResults },
  findSlotsMaxWindowAllRequired: { ...TEAM_QUERIES.findSlotsAllRequired, window: { from: `20270301T000000@${C}`, to: `20270601T000000@${C}` }, step: "PT5M", maxResults: LIMITS.maxSlotResults },
};

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] as number;
  return { n: s.length, median: +q(0.5).toFixed(2), p95: +q(0.95).toFixed(2), max: +(s[s.length - 1] as number).toFixed(2) };
};
const summary = (v: any) => (v.ok ? (v.value.results ? { results: v.value.count, matched: v.value.matched, candidates: v.value.searched.candidates } : { intervals: v.value.busy.reduce((n: number, b: any) => n + b.intervals.length, 0) }) : { code: v.code, details: v.details });

const state = buildTeam();
const tmp = mkdtempSync(join(tmpdir(), "calendar-slots-measure-"));
const statePath = join(tmp, "state.json");
writeFileSync(statePath, JSON.stringify(state));

// ---------------------------------------------------------------------------------------------- Node
const node: Record<string, unknown> = {};
for (const [name, q] of Object.entries(QUERIES)) {
  const out = readCalendar(state, q);
  for (let i = 0; i < 3; i++) readCalendar(state, q);
  const t: number[] = [];
  for (let i = 0; i < 20; i++) {
    const s = performance.now();
    readCalendar(state, q);
    t.push(performance.now() - s);
  }
  node[name] = { ...stats(t), bytes: JSON.stringify(out).length, ...summary(out) };
}

const probe = join(tmp, "probe.ts");
writeFileSync(probe, `import { readFileSync } from "node:fs";
import { readCalendar } from ${JSON.stringify(at("src", "index.ts"))};
const state = JSON.parse(readFileSync(process.argv[2], "utf8"));
const queries = JSON.parse(process.argv[3]);
for (const q of queries) { const r = readCalendar(state, q); if (!r.ok && r.code !== "TooManyInstances" && r.code !== "QueryTooLarge") process.exit(2); }
`);
function nodeRuns(mib: number, queries: object[]): boolean {
  try {
    execFileSync(process.execPath, [`--max-old-space-size=${mib}`, probe, statePath, JSON.stringify(queries)], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
async function floor(runs: (mib: number) => boolean | Promise<boolean>): Promise<number> {
  let lo = 4;
  let hi = 256;
  if (!(await runs(hi))) return Infinity;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (await runs(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}
const allQueries = Object.values(QUERIES);
const nodeHeap = { stateOnly: await floor((m) => nodeRuns(m, [])), withQueries: await floor((m) => nodeRuns(m, allQueries)) };

// ------------------------------------------------------------------------------------------- workerd
const wdir = join(tmp, "workerd");
execFileSync("mkdir", ["-p", wdir]);
await build({
  stdin: {
    resolveDir: at(),
    loader: "js",
    contents: `import { readCalendar } from "./src/index.ts";
let state;
export default { async fetch(req) {
  const url = new URL(req.url);
  if (url.pathname === "/load") { state = await req.json(); return new Response("ok"); }
  const r = readCalendar(state, await req.json());
  return new Response(r.ok || r.code === "TooManyInstances" || r.code === "QueryTooLarge" ? JSON.stringify(r) : "fail", { status: r.ok || r.code === "TooManyInstances" || r.code === "QueryTooLarge" ? 200 : 500 });
} };`,
  },
  bundle: true,
  platform: "browser",
  format: "esm",
  outfile: join(wdir, "slots.mjs"),
  logLevel: "silent",
});
async function workerd<T>(v8Flags: string[], body: (call: (path: string, payload: unknown) => Promise<Response>) => Promise<T>): Promise<T | undefined> {
  writeFileSync(join(wdir, "config.capnp"), `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  v8Flags = [${v8Flags.map((f) => JSON.stringify(f)).join(",")}],
  sockets = [(name="http",address="127.0.0.1:0",http=(),service="slots")],
  services = [(name="slots",worker=(compatibilityDate="2026-11-01",modules=[(name="slots.mjs",esModule=embed "slots.mjs")]))]
);`);
  const child = spawn(at("node_modules", ".bin", "workerd"), ["serve", "config.capnp", "--control-fd", "3"], { cwd: wdir, stdio: ["ignore", "ignore", "ignore", "pipe"] });
  try {
    const port = await Promise.race([once(child.stdio[3] as Readable, "data").then(([d]) => JSON.parse(String(d)).port as number), once(child, "exit").then(() => 0)]);
    if (!port) return undefined;
    const call = (path: string, payload: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: JSON.stringify(payload) });
    return await body(call);
  } catch {
    return undefined;
  } finally {
    child.kill();
  }
}
const wd = await workerd([], async (call) => {
  await call("/load", state);
  const out: Record<string, unknown> = {};
  for (const [name, q] of Object.entries(QUERIES)) {
    const first = performance.now();
    const res = (await (await call("/", q)).json()) as any;
    const cold = performance.now() - first;
    for (let i = 0; i < 3; i++) await (await call("/", q)).text();
    const t: number[] = [];
    for (let i = 0; i < 20; i++) {
      const s = performance.now();
      await (await call("/", q)).text();
      t.push(performance.now() - s);
    }
    const same = JSON.stringify(res) === JSON.stringify(readCalendar(state, q));
    if (!same) throw new Error(`${name}: workerd differs from Node`);
    out[name] = { ...stats(t), first: +cold.toFixed(2), identicalToNode: same, ...summary(res) };
  }
  return out;
});
if (!wd) throw new Error("workerd measurement failed");
const wdRuns = (queries: object[]) => async (mib: number) =>
  (await workerd([`--max-old-space-size=${mib}`], async (call) => {
    if (!(await call("/load", state)).ok) return false;
    for (const q of queries) if (!(await call("/", q)).ok) return false;
    return true;
  })) === true;
const workerdHeap = { stateOnly: await floor(wdRuns([])), withQueries: await floor(wdRuns(allQueries)) };
rmSync(tmp, { recursive: true, force: true });

const out = {
  engine: ENGINE.version,
  machine: { cpu: cpus()[0]?.model ?? "", cpus: cpus().length, node: process.version, workerd: execFileSync(at("node_modules", ".bin", "workerd"), ["--version"], { encoding: "utf8" }).trim() },
  workload: { events: Object.keys(state.events).length, maxEvents: LIMITS.maxEvents, stateBytes: canonicalBytes(state), people: 10, rooms: 3, zones: ["America/Chicago x4", "Europe/London x3", "Asia/Kolkata x3"] },
  queries: QUERIES,
  node,
  workerd: wd,
  heapFloorMiB: { node: nodeHeap, workerd: workerdHeap, note: "smallest --max-old-space-size (MiB) under which loading the state (and running every query) succeeds" },
  limits: { maxQueryParticipants: LIMITS.maxQueryParticipants, maxFreeBusyDays: LIMITS.maxFreeBusyDays, maxFreeBusyIntervals: LIMITS.maxFreeBusyIntervals, maxSlotWindowDays: LIMITS.maxSlotWindowDays, maxSlotResults: LIMITS.maxSlotResults, minSlotStepSeconds: LIMITS.minSlotStepSeconds, maxExternalIntervals: LIMITS.maxExternalIntervals },
};
writeFileSync(at("docs", "slots-measure.json"), stableJson(out));
console.log(stableJson({ node, workerd: wd, heapFloorMiB: out.heapFloorMiB, workload: out.workload }));
