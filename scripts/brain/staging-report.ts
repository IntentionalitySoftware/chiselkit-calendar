// Reads the wrangler tail output of the staging run (scripts/brain/staging.ts report <dir>) and writes
// proof/staging/staging.json: the parity result against proof/consumer/standalone.json, the RPC checks, the
// measurements with the local workerd reference (<dir>/local/local.json) and the published M4/M5 numbers, and
// the deploy and teardown evidence (<dir>/evidence.json). Carries no ids beyond Worker names and no user content.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { at, stableJson } from "../lib/common.ts";
import type { Sample } from "./staging-lib.ts";

type Helpers = { parity: (r: Record<string, any>) => any; summarize: (s: any[], r: any[], a: any[]) => any; summarizeSlots: (r: any[]) => any; POOL: number; engine: string; contractEngine: string };

/** wrangler tail --format json prints one pretty-printed JSON object per event; split the concatenated stream. */
export function events(text: string): any[] {
  const out: any[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth++ === 0) start = i;
    } else if (ch === "}" && --depth === 0) out.push(JSON.parse(text.slice(start, i + 1)));
  }
  return out;
}

/** Reassemble the host's STAGING lines into one result per scheduled minute. */
export function hostResults(evs: any[], run: string) {
  const parts = new Map<number, Map<number, string>>();
  const counts = new Map<number, number>();
  for (const e of evs)
    for (const log of e.logs ?? [])
      for (const m of log.message ?? []) {
        const match = /^STAGING (\S+) (\d+) (\d+)\/(\d+) ([\s\S]*)$/.exec(String(m));
        if (!match || match[1] !== run) continue;
        const minute = Number(match[2]);
        if (!parts.has(minute)) parts.set(minute, new Map());
        parts.get(minute)!.set(Number(match[3]), match[5] as string);
        counts.set(minute, Number(match[4]));
      }
  const out: any[] = [];
  for (const [minute, p] of [...parts].sort((a, b) => a[0] - b[0])) {
    const n = counts.get(minute)!;
    if (p.size !== n) throw new Error(`minute ${minute}: ${p.size} of ${n} log chunks`);
    out.push(JSON.parse(Array.from({ length: n }, (_, i) => p.get(i + 1)).join("")));
  }
  return out;
}

const round = (x: number) => +x.toFixed(1);
function stat(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] as number;
  return { n: s.length, median: round(q(0.5)), p95: round(q(0.95)), min: round(s[0] as number), max: round(s[s.length - 1] as number) };
}

/** The calendar Worker's own invocations from its tail: outcome, and CPU and wall time where the tail reports them. */
function calendarInvocations(evs: any[]) {
  const outcomes: Record<string, number> = {};
  const cpu: number[] = [];
  const wall: number[] = [];
  const exceptions: string[] = [];
  for (const e of evs) {
    outcomes[e.outcome ?? "unknown"] = (outcomes[e.outcome ?? "unknown"] ?? 0) + 1;
    if (typeof e.cpuTime === "number") cpu.push(e.cpuTime);
    if (typeof e.wallTime === "number") wall.push(e.wallTime);
    for (const x of e.exceptions ?? []) exceptions.push(String(x.name) + ": " + String(x.message).slice(0, 160));
  }
  return { events: evs.length, outcomes, cpuTimeMs: stat(cpu), wallTimeMs: stat(wall), cpuOver1s: cpu.filter((x) => x > 1000).length, exceptions: [...new Set(exceptions)], logLines: evs.reduce((n, e) => n + (e.logs?.length ?? 0), 0) };
}

export function report(dir: string, h: Helpers) {
  const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"));
  const hostEvents = events(readFileSync(join(dir, "host-tail.jsonl"), "utf8"));
  const results = hostResults(hostEvents, plan.run);
  const calEvents = events(readFileSync(join(dir, "calendar-tail.jsonl"), "utf8"));
  const local = JSON.parse(readFileSync(join(dir, "local", "local.json"), "utf8"));
  const evidence = JSON.parse(readFileSync(join(dir, "evidence.json"), "utf8"));
  const errors = results.filter((r) => r.phase === "error");

  const parities = results.filter((r) => r.phase === "parity").map((r) => {
    const res = r.result;
    const checks = res.checks;
    const localChecks = local.parity.checks;
    return {
      minute: r.minute,
      parity: h.parity(res.run.result),
      head: res.run.head,
      revisionClockExport: res.run.revisionClockExport,
      fetchThroughBinding: res.fetchStatuses,
      notExposed: res.notExposed,
      privateHelpers: res.privateHelpers,
      checks,
      checksEqualLocalWorkerd: stableJson(checks) === stableJson(localChecks),
      destroyed: res.destroyed,
    };
  });

  const setups = results.filter((r) => r.phase === "setup").map((r) => r.result);
  const measures = results.filter((r) => r.phase === "measure").map((r) => r.result);
  const sizes: Record<string, unknown> = {};
  for (const size of ["typical", "atLimit"]) {
    const s = setups.flatMap((x) => ["r", "w"].map((p) => x[`${size}-${p}${x.k}`]).filter(Boolean));
    sizes[size] = h.summarize(s, measures.map((m) => m[`${size}Read`]), measures.map((m) => m[`${size}Apply`]));
  }
  const team = h.summarizeSlots(measures.map((m) => m.slots));
  // Each tick's host runs in whatever location the cron lands in, so the binding round trip moves from tick to
  // tick; the cold cost is the first call minus the warm call that follows it in the same tick.
  const paired = (key: string) => stat(measures.map((m) => m[key]).filter((x) => x?.cold.code === "ok" && x?.warm.code === "ok").map((x) => x.cold.ms - x.warm.ms));
  const coldMinusWarmMs = {
    typicalRead: paired("typicalRead"),
    typicalApply: paired("typicalApply"),
    atLimitRead: paired("atLimitRead"),
    atLimitApply: paired("atLimitApply"),
    findSlots: stat(measures.map((m) => m.slots.findSlots).filter((x) => x.cold.code === "ok").map((x) => x.cold.ms - (stat(x.warm.map((w: Sample) => w.ms))?.median ?? 0))),
  };
  const perTick = measures.map((m) => ({ m: m.m, p: m.p, typicalRead: [m.typicalRead.cold.ms, m.typicalRead.warm.ms], typicalApply: [m.typicalApply.cold.ms, m.typicalApply.warm.ms], atLimitRead: [m.atLimitRead.cold.ms, m.atLimitRead.warm.ms], atLimitApply: [m.atLimitApply.cold.ms, m.atLimitApply.warm.ms], findSlots: [m.slots.findSlots.cold.ms, ...m.slots.findSlots.warm.map((w: Sample) => w.ms)] }));
  const teamCreate = setups.map((x) => x.team as Sample);

  const m4 = JSON.parse(readFileSync(at("proof", "brain", "measure.json"), "utf8"));
  const m5 = JSON.parse(readFileSync(at("docs", "slots-measure.json"), "utf8"));
  const published = {
    source: "proof/brain/measure.json (M4, workerd column) and docs/slots-measure.json (M5, workerd column; the kit's read inside an isolate, no Brain)",
    machine: { m4: m4.machine, m5: m5.machine },
    typical: { createMs: m4.typical.workerd.createMs, applyMedianMs: m4.typical.workerd.applyMs.median, readMedianMs: m4.typical.workerd.readMs.median, coldOpen: m4.typical.workerd.coldOpen, stateBytes: m4.typical.workerd.stateBytes },
    atLimit: { createMs: m4.atLimit.workerd.createMs, applyMedianMs: m4.atLimit.workerd.applyMs.median, readMedianMs: m4.atLimit.workerd.readMs.median, coldOpen: m4.atLimit.workerd.coldOpen, stateBytes: m4.atLimit.workerd.stateBytes },
    findSlots: { first: m5.workerd.findSlots.first, median: m5.workerd.findSlots.median, allRequiredFirst: m5.workerd.findSlotsAllRequired.first ?? null, allRequiredMedian: m5.workerd.findSlotsAllRequired.median },
  };

  const out = {
    engine: h.engine,
    contractEngine: h.contractEngine,
    plan: { pool: h.POOL, ...plan },
    method: readFileSync(join(dir, "method.txt"), "utf8").trim(),
    evidence,
    parity: parities,
    measure: { cloudflare: { ...sizes, team, coldMinusWarmMs, perTick, teamCreateMs: stat(teamCreate.filter((x) => x.code === "ok").map((x) => x.ms)), ticks: { setup: setups.length, measure: measures.length } }, localWorkerd: local.measure, published },
    limits: {
      hostErrors: errors.map((e) => e.error),
      note: "wrangler tail samples under load, so the tail rows are a sample of the invocations; analytics (evidence.analytics) covers all of them",
      calendarEntrypoint: calendarInvocations(calEvents.filter((e) => e.executionModel !== "durableObject")),
      calendarObjects: calendarInvocations(calEvents.filter((e) => e.executionModel === "durableObject")),
      host: calendarInvocations(hostEvents),
    },
  };
  mkdirSync(at("proof", "staging"), { recursive: true });
  writeFileSync(at("proof", "staging", "staging.json"), stableJson(out));
  console.log(JSON.stringify({ parity: parities.map((p) => ({ minute: p.minute, equal: p.parity.equal, checksEqualLocal: p.checksEqualLocalWorkerd })), ticks: out.measure.cloudflare.ticks, errors: errors.length, objects: out.limits.calendarObjects }, null, 1));
}
