// Measures the calendar binding in private workerd (and Node for comparison): edit latency and memory at a
// typical size and near maxStateBytes, cold open (snapshot + journal tail) and full journal replay.
// npm run measure:brain writes proof/brain/measure.json. Timings are wall-clock from the calling process.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { ENGINE, LIMITS, calendarKit, canonicalBytes, type State } from "../../src/index.ts";
import { at, stableJson } from "../lib/common.ts";
import { buildAtLimit, buildTypical, edit } from "./measure-lib.ts";
import { NOW, SEED, bundleWorker, context, nodeHost, workerdHost, type Host } from "./hosts.ts";
import { BRAIN_SHA, linkBrain } from "./pin.ts";

linkBrain();
const inputs = { clockMs: NOW, seed: SEED, timeZone: "UTC" };

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] as number;
  return { n: s.length, median: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +(s[s.length - 1] as number).toFixed(1) };
};
const rss = (pid: number | undefined) => (pid ? Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) * 1024 : 0);
const mib = (b: number) => +(b / 1048576).toFixed(1);

async function timed<T>(f: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const v = await f();
  return [v, performance.now() - t];
}

function corruptSnapshots(dir: string) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) corruptSnapshots(p);
    else if (name.endsWith(".sqlite")) {
      const db = new DatabaseSync(p);
      try {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='snapshots'").get()) db.exec("DELETE FROM snapshot_parts; DELETE FROM snapshots;");
      } finally {
        db.close();
      }
    }
  }
}

async function run(host: Host, dir: string, state: State, artifact: string) {
  const ctx = context(artifact);
  const call = (m: string, i: unknown = {}) => host.call(m, i, ctx);
  let peak = rss(host.pid?.());
  const idle = peak;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      peak = Math.max(peak, rss(host.pid?.()));
      await new Promise((r) => setTimeout(r, 25));
    }
  })();
  const [created, createMs] = await timed(() => call("create", { state: calendarKit.checkpoint(state) }));
  if (!created.ok) throw new Error(`create: ${created.code}`);
  const heads: number[] = [];
  for (let i = 0; i < 10; i++) heads.push((await timed(() => call("head")))[1]);
  const lat: number[] = [];
  const N = 63;
  for (let i = 0; i < N; i++) {
    const [w, ms] = await timed(() => call("apply", { requestId: i + 1, edits: edit(i) }));
    if (!w.ok) throw new Error(`apply ${i}: ${w.code} ${JSON.stringify(w.details)}`);
    if (i >= 3) lat.push(ms);
  }
  const reads: number[] = [];
  for (let i = 0; i < 5; i++) reads.push((await timed(() => call("read")))[1]);
  const expands: number[] = [];
  for (let i = 0; i < 5; i++) expands.push((await timed(() => call("verifyIntegrity")))[1]);
  // Cold open: restart, then the first read (latest snapshot or tx 0 plus the journal tail).
  await host.restart();
  const restartIdle = rss(host.pid?.());
  const [, coldRead] = await timed(() => call("read"));
  await host.restart();
  const [, coldApply] = await timed(() => call("apply", { requestId: 1000, edits: edit(1) }));
  const head = Number((await call("head")).value.tx);
  // Full replay: drop the snapshot while stopped, so the first read replays every journalled edit.
  await host.stop();
  corruptSnapshots(dir);
  await host.restart();
  const [replayed, replayMs] = await timed(() => call("read"));
  if (!replayed.ok) throw new Error("replay read failed");
  sampling = false;
  await sampler;
  return {
    stateBytes: canonicalBytes(state),
    events: Object.keys(state.events).length,
    createMs: +createMs.toFixed(1),
    headRpcMs: stats(heads),
    applyMs: stats(lat),
    readMs: stats(reads),
    verifyIntegrityMs: stats(expands),
    coldOpen: { firstReadMs: +coldRead.toFixed(1), firstApplyMs: +coldApply.toFixed(1), note: "after a restart; snapshot at tx 64 or the created state, plus the journal tail" },
    fullReplay: { tx: head, ms: +replayMs.toFixed(1) },
    ...(host.pid ? { rssMiB: { idleAfterStart: mib(idle), idleAfterRestart: mib(restartIdle), peak: mib(peak) } } : {}),
  };
}

/** Smallest V8 old-space cap (workerd v8Flags --max-old-space-size, shared by every isolate of the process) under which create + 70 applies + restart + read all succeed. */
async function heapFloor(state: State, dir: string, variant: "binding" | "plainJsonBackend"): Promise<number | null> {
  for (const mb of [16, 20, 24, 26, 28, 32, 48, 64, 96, 128]) {
    const d = join(dir, `floor-${variant}-${mb}`);
    mkdirSync(d, { recursive: true });
    await bundleWorker(d, "floor", [`--max-old-space-size=${mb}`, "--max-semi-space-size=1"], variant);
    const h = await workerdHost(d, "floor", true);
    let ok = false;
    try {
      const c = await h.call("create", { state: calendarKit.checkpoint(state) });
      ok = c.ok;
      for (let i = 0; ok && i < 70; i++) ok = (await h.call("apply", { requestId: i + 1, edits: edit(i) })).ok;
      if (ok) {
        await h.restart();
        ok = (await h.call("read")).ok;
      }
    } catch {
      ok = false;
    } finally {
      await h.stop().catch(() => {});
    }
    if (ok) return mb;
  }
  return null;
}

/** Median workerd apply latency with the binding's hooks vs jsonBackend(calendarKit) used unchanged. */
async function variantLatency(state: State, dir: string) {
  const out: Record<string, number> = {};
  for (const variant of ["binding", "plainJsonBackend"] as const) {
    const d = join(dir, `latency-${variant}`);
    mkdirSync(d, { recursive: true });
    await bundleWorker(d, "latency", [], variant);
    const h = await workerdHost(d, "latency");
    try {
      await h.call("create", { state: calendarKit.checkpoint(state) });
      const t: number[] = [];
      for (let i = 0; i < 40; i++) {
        const [w, ms] = await timed(() => h.call("apply", { requestId: i + 1, edits: edit(i) }));
        if (!w.ok) throw new Error(w.code);
        if (i >= 3) t.push(ms);
      }
      out[variant] = stats(t).median;
    } finally {
      await h.stop();
    }
  }
  return out;
}

/** The kit's own work per edit in-process (parse, apply, changes, limits), without Brain or copies. */
function kitApply(state: State) {
  const times: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    const r = calendarKit.apply(state, edit(i), inputs);
    if (!r.ok) throw new Error(r.code);
    times.push(performance.now() - t);
  }
  return stats(times);
}

const sizes = { typical: buildTypical(), atLimit: buildAtLimit() };
const out: Record<string, unknown> = {
  brain: BRAIN_SHA,
  engine: ENGINE.version,
  machine: `${cpus()[0]?.model ?? "unknown"} x${cpus().length}, Node ${process.versions.node}, workerd ${execFileSync(at("node_modules", ".bin", "workerd"), ["--version"], { encoding: "utf8" }).trim()}`,
  limits: { maxStateBytes: LIMITS.maxStateBytes, maxEvents: LIMITS.maxEvents, brainStateCap: 4 * 1048576 },
  method: "63 applies per size (moveInstance / series retitle / createEvent / instance patch, round-robin; first 3 dropped), timed from the calling Node process over HTTP to the workerd caller worker (headRpcMs is the round-trip floor). RSS is the whole workerd process (runtime included, garbage not yet collected) sampled every 25 ms. heapFloorMiB is the smallest V8 old-space cap (workerd v8Flags) under which create + 70 applies + restart + read succeed, i.e. the heap the edit path really needs, against Cloudflare's 128 MB isolate limit. applyMedianMsByBackend compares the binding's hooks with jsonBackend(calendarKit) used unchanged.",
};
const tmp = mkdtempSync(join(tmpdir(), "calendar-brain-measure-"));
try {
  for (const [name, state] of Object.entries(sizes)) {
    const wdir = join(tmp, name + "-workerd");
    mkdirSync(wdir);
    const bundle = await bundleWorker(wdir, "measure-" + name);
    const w = await workerdHost(wdir, name);
    const workerd = await run(w, wdir, state, name).finally(() => w.stop());
    const ndir = join(tmp, name + "-node");
    const n = nodeHost(ndir, name);
    const node = await run(n, ndir, state, name).finally(() => n.stop());
    const heapFloorMiB = { binding: await heapFloor(state, join(tmp, name), "binding"), plainJsonBackend: await heapFloor(state, join(tmp, name), "plainJsonBackend") };
    out[name] = { workerd, node, kitApplyMs: kitApply(state), heapFloorMiB, applyMedianMsByBackend: await variantLatency(state, join(tmp, name)), bundleBytes: bundle };
    console.log(name, JSON.stringify(out[name]));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
writeFileSync(at("proof", "brain", "measure.json"), stableJson(out));
