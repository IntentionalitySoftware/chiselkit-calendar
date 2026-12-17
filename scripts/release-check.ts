// Deploy release check for the hosted Calendar Worker (CHISELKIT-STANDARD §4). Nothing here deploys.
//   node scripts/release-check.ts              checks dist/worker and dist/workerd (npm run build:worker first)
//   node scripts/release-check.ts --self-test  proves the check refuses every mutant (no Brain needed)
// Config (dist/worker/wrangler.json): no route, custom domain, workers.dev or preview URL at the top level or
// in any env; one SQLite Durable Object class (CalendarObject) bound as ARTIFACTS everywhere; production is
// chiselkit-calendar and staging (the only env) is chiselkit-staging-calendar; sampled observability at
// most 0.1 with no traces, logpush or tail consumers; no services, triggers, assets or the test binding.
// Bundle: exports exactly CalendarObject, Calendars and a default fetch, writes no console output, and is
// the same file the local workerd test artifact runs. Runtime (in workerd): the default fetch and the
// Calendars fetch answer 404 to every method and path; every contract method exists on the binding and
// returns the typed envelope (InvalidContext for a bad context, a contract error code otherwise); nothing
// outside the contract is callable; a throw or a reset inside an object becomes EngineUnavailable.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { createInterface } from "node:readline";
import { CONTRACT, ERROR_CODES, METHODS } from "../contract/contract.ts";
import { at, sha256, stableJson } from "./lib/common.ts";
import { HOST_BRIDGE, MAIN, STAGING_NAME, WORKER_NAME, workerdConfig, wranglerConfig } from "./worker-build.ts";

type Config = Record<string, any>;
const ROUTE_KEYS = new Set(["route", "routes", "custom_domain", "custom_domains"]);
const FORBIDDEN = ["services", "triggers", "assets", "site", "tail_consumers", "logpush", "unsafe", "dispatch_namespaces"];
const BINDINGS = [{ name: "ARTIFACTS", class_name: "CalendarObject" }];
const MAX_SAMPLING = 0.1;

function* walk(value: unknown, path = "$"): Generator<[string, string, unknown]> {
  if (Array.isArray(value)) for (const [i, v] of value.entries()) yield* walk(v, `${path}[${i}]`);
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      yield [`${path}.${k}`, k, v];
      yield* walk(v, `${path}.${k}`);
    }
}
const rateOk = (v: unknown) => typeof v === "number" && v > 0 && v <= MAX_SAMPLING;

export function configProblems(config: Config): string[] {
  const out: string[] = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) return ["the configuration is not a JSON object"];
  for (const [path, key, value] of walk(config)) {
    if (ROUTE_KEYS.has(key)) out.push(`${path}: routes and custom domains are forbidden (the only way in is the Service Binding)`);
    if (FORBIDDEN.includes(key) && !(key === "logpush" && value === false)) out.push(`${path}: ${key} is not allowed`);
    if (key === "CALENDAR_TEST" || value === "CALENDAR_TEST") out.push(`${path}: CALENDAR_TEST is a test-only binding and must not deploy`);
  }
  if (config.name !== WORKER_NAME) out.push(`name is ${JSON.stringify(config.name)}, expected ${JSON.stringify(WORKER_NAME)}`);
  if (config.main !== MAIN) out.push(`main is ${JSON.stringify(config.main)}, expected ${JSON.stringify(MAIN)}`);
  if (typeof config.compatibility_date !== "string") out.push("compatibility_date is not set");
  const envs = config.env;
  if (!envs || typeof envs !== "object" || Array.isArray(envs) || Object.keys(envs).join() !== "staging") out.push(`env must hold exactly one env, staging; got ${JSON.stringify(envs && typeof envs === "object" ? Object.keys(envs) : envs)}`);
  const staging = envs && typeof envs === "object" && envs.staging && typeof envs.staging === "object" ? envs.staging : {};
  if (staging.name !== STAGING_NAME) out.push(`env.staging.name is ${JSON.stringify(staging.name)}, expected ${JSON.stringify(STAGING_NAME)}`);
  const blocks: [string, Config][] = [["$", config], ...Object.entries(envs && typeof envs === "object" ? envs : {}).map(([n, b]) => [`$.env.${n}`, b as Config] as [string, Config])];
  for (const [path, block] of blocks) {
    if (!block || typeof block !== "object") {
      out.push(`${path} is not an object`);
      continue;
    }
    for (const key of ["workers_dev", "preview_urls"]) if (block[key] !== false) out.push(`${path}.${key} must be exactly false, got ${JSON.stringify(block[key])}`);
    if (JSON.stringify(block.durable_objects?.bindings) !== JSON.stringify(BINDINGS)) out.push(`${path}.durable_objects.bindings must be exactly ARTIFACTS -> CalendarObject (wrangler does not inherit it), got ${JSON.stringify(block.durable_objects?.bindings)}`);
    const seen = block.observability;
    if (!seen || seen.enabled !== true || !rateOk(seen.head_sampling_rate)) out.push(`${path}.observability must be enabled with 0 < head_sampling_rate <= ${MAX_SAMPLING}, got ${JSON.stringify(seen)}`);
    else {
      if (seen.logs !== undefined && (typeof seen.logs !== "object" || ("head_sampling_rate" in seen.logs && !rateOk(seen.logs.head_sampling_rate)))) out.push(`${path}.observability.logs sampling must be above 0 and at most ${MAX_SAMPLING}`);
      if (seen.traces !== undefined && !(seen.traces && seen.traces.enabled === false)) out.push(`${path}.observability.traces must be absent or disabled`);
    }
  }
  const migrations: Config[] = Array.isArray(config.migrations) ? config.migrations : [];
  if (!migrations.some((m) => (m?.new_sqlite_classes ?? []).includes("CalendarObject"))) out.push("no migration lists CalendarObject in new_sqlite_classes");
  if (migrations.some((m) => (m?.new_classes ?? []).includes("CalendarObject"))) out.push("CalendarObject is in new_classes (key-value storage); it must be a SQLite class");
  return out;
}

export function bundleProblems(code: string): string[] {
  const out: string[] = [];
  const exports = code.match(/export\s*\{([^}]*)\};?\s*$/);
  const names = exports ? (exports[1] as string).split(",").map((s) => s.trim()).filter(Boolean).map((s) => s.split(/\s+as\s+/).pop()).sort() : [];
  if (JSON.stringify(names) !== JSON.stringify(["CalendarObject", "Calendars", "default"])) out.push(`the bundle must export exactly CalendarObject, Calendars and default, got ${JSON.stringify(names)}`);
  out.push(...consoleProblems(code));
  const imports = [...code.matchAll(/^\s*(?:import|export)\b[^;"']*?\bfrom\s*["']([^"']+)["']/gm)].map((m) => m[1]);
  if (imports.some((m) => m !== "cloudflare:workers") || /(?<![\w.`'"])import\s*\(\s*["'`]/.test(code)) out.push(`the bundle imports modules other than cloudflare:workers: ${JSON.stringify(imports)}`);
  return out;
}

export function consoleProblems(code: string): string[] {
  return /\bconsole\s*\.\s*[a-z]+\s*\(/.test(code) ? ["the bundle writes console output (logs must carry no user content; the Worker writes none)"] : [];
}

// --------------------------------------------------------------------------------------------- runtime

type Served = { port: number; calendarPort: number; stop(): Promise<void> };

export async function serve(dir: string, config: string, data: string): Promise<Served> {
  const child = spawn(at("node_modules", ".bin", "workerd"), ["serve", config, "-d", `disk=${data}`, "--socket-addr", "http=127.0.0.1:0", "--socket-addr", "calendar-http=127.0.0.1:0", "--control-fd", "3"], { cwd: dir, stdio: ["ignore", "ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (d) => (stderr += String(d)));
  const ports: Record<string, number> = {};
  const lines = createInterface({ input: child.stdio[3] as Readable });
  const ready = new Promise<void>((resolve) =>
    lines.on("line", (line) => {
      const e = JSON.parse(line) as { event: string; socket: string; port: number };
      if (e.event === "listen") ports[e.socket] = e.port;
      if (ports.http && ports["calendar-http"]) resolve();
    }),
  );
  const exited = once(child, "exit").then(() => {
    throw new Error(`workerd exited: ${stderr.slice(0, 2000)}`);
  });
  await Promise.race([ready, exited]);
  exited.catch(() => {});
  return {
    port: ports.http as number,
    calendarPort: ports["calendar-http"] as number,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const ended = once(child, "exit");
      child.kill();
      await ended;
    },
  };
}

export function hostCall(port: number) {
  return async (body: unknown): Promise<any> => {
    const r = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify(body) });
    return r.json();
  };
}

const HTTP_METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"];
const PATHS = ["/", "/calendars", "/admin", "/cdn-cgi/trace", "/__scheduled"];
const NOT_EXPOSED = ["call", "query", "injectFault", "markTombstone", "tombstonePin", "submitJob", "trace", "alarm"];

/** Runtime checks against a served test artifact (workerd.test.capnp): returns problems and the evidence. */
export async function runtimeProblems(served: Served, nowMs: number): Promise<{ problems: string[]; evidence: Record<string, unknown> }> {
  const out: string[] = [];
  const call = hostCall(served.port);
  const statuses = new Set<string>();
  for (const method of HTTP_METHODS)
    for (const path of PATHS) {
      const direct = await fetch(`http://127.0.0.1:${served.calendarPort}${path}`, { method }).then((r) => r.status);
      const probed = await call({ probe: { method, path } });
      statuses.add(`${direct}/${probed.named}/${probed.default}`);
      if (direct !== 404 || probed.named !== 404 || probed.default !== 404) out.push(`${method} ${path}: default fetch ${direct}, Calendars fetch ${probed.named}, default via binding ${probed.default}; expected 404`);
    }
  const ctx = (artifact: string) => ({ version: 1, issuedAt: nowMs, organization: "release-check", canvas: "c", artifact, actor: { kind: "system", id: "release-check", label: "Release check" }, role: "system" });
  const envelope = (r: any) => r && typeof r === "object" && (r.ok === true ? "value" in r : r.ok === false && typeof r.code === "string" && typeof r.message === "string");
  const codes: Record<string, string> = {};
  for (const method of METHODS) {
    const bad = await call({ ctx: { version: 1 }, method, input: {} });
    if (!envelope(bad) || bad.code !== "InvalidContext") out.push(`${method}: a bad context must return InvalidContext, got ${JSON.stringify(bad).slice(0, 200)}`);
    const missing = await call({ ctx: ctx(`release-check-missing-${method}`), method, input: method === "fork" ? { requestId: 1, target: ctx("release-check-target") } : {} });
    if (!envelope(missing)) out.push(`${method}: the answer is not the typed envelope: ${JSON.stringify(missing).slice(0, 200)}`);
    else if (!missing.ok && !(ERROR_CODES as readonly string[]).includes(missing.code)) out.push(`${method}: ${missing.code} is not a contract error code`);
    else if (!missing.ok && missing.code === "EngineUnavailable") out.push(`${method}: EngineUnavailable with no fault injected (the method throws)`);
    codes[method] = missing.ok ? "ok" : missing.code;
  }
  for (const name of NOT_EXPOSED) {
    const r = await call({ ctx: ctx("release-check-missing"), method: name, input: {} });
    if (envelope(r)) out.push(`${name} is callable on the Calendars binding; only contract methods may be`);
  }
  // Faults: a throw inside the object and a reset of the object both become EngineUnavailable, then the artifact recovers.
  const art = "release-check-faults";
  const created = await call({ ctx: ctx(art), method: "create", input: { state: { v: 1, tzdb: CONTRACT.tzdb, zone: "UTC", cals: {}, events: {}, res: {}, avail: {} } } });
  const faults: Record<string, unknown> = {};
  for (const [kind, method, input] of [["throw", "expand", { window: { from: "20270101", to: "20270102" } }], ["reset", "apply", { requestId: 1, edits: [{ op: "addCalendar", id: "x", calendar: { name: "X" } }] }], ["reset", "expand", { window: { from: "20270101", to: "20270102" } }]] as const) {
    const injected = await call({ fault: { artifact: art, kind } });
    const r = await call({ ctx: ctx(art), method, input });
    const after = await call({ ctx: ctx(art), method: "head", input: {} });
    faults[`${kind}:${method}`] = { injected: injected.injected, code: r.code ?? (r.ok ? "ok" : null), details: r.details ?? null, recovered: after.ok === true };
    if (!injected.injected || r.ok !== false || r.code !== "EngineUnavailable" || r.details?.retryable !== true || after.ok !== true) out.push(`fault ${kind} during ${method}: expected EngineUnavailable (retryable) and a recovered artifact, got ${JSON.stringify(r).slice(0, 200)}`);
  }
  const retried = await call({ ctx: ctx(art), method: "apply", input: { requestId: 1, edits: [{ op: "addCalendar", id: "x", calendar: { name: "X" } }] } });
  if (!retried.ok) out.push(`retrying the write after EngineUnavailable failed: ${JSON.stringify(retried).slice(0, 200)}`);
  return {
    problems: out,
    evidence: {
      fetch: { methods: HTTP_METHODS, paths: PATHS, statuses: [...statuses].sort() },
      methods: { count: METHODS.length, onMissingArtifact: codes, badContext: "InvalidContext" },
      notExposed: NOT_EXPOSED,
      faults: { created: created.ok === true, ...faults, retryAfterReset: retried.ok === true ? "ok" : retried.code },
    },
  };
}

// ------------------------------------------------------------------------------------------- self-test

const NOW = Date.UTC(2026, 11, 16, 12);
function fakeWorker(m: { fetchStatus?: number; namedStatus?: number; drop?: string; throwIn?: string; raw?: string; extra?: string; noCatch?: boolean; noCalendars?: boolean; log?: boolean } = {}): string {
  const methods = (METHODS as readonly string[])
    .filter((n) => n !== m.drop)
    .map((n) => `  async ${n}(ctx, input) { return this.run(${JSON.stringify(n)}, ctx, input); }`)
    .join("\n");
  return `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
const ARTIFACT_PREFIX = "artifact:";
export class CalendarObject extends DurableObject {
  async injectFault(kind) { this.fault = kind; return true; }
  async op(name, ctx) {
    const f = this.fault; this.fault = undefined;
    if (f === "reset") this.ctx.abort("fault");
    if (f === "throw") throw new Error("fault");
    ${m.throwIn ? `if (name === ${JSON.stringify(m.throwIn)}) throw new Error("bug");` : ""}
    ${m.raw ? `if (name === ${JSON.stringify(m.raw)}) return { error: "raw" };` : ""}
    ${m.log ? 'console.log("user content", JSON.stringify(ctx));' : ""}
    if (name === "create") { await this.ctx.storage.put("c", 1); return { ok: true, value: { tx: "0" } }; }
    return (await this.ctx.storage.get("c")) ? { ok: true, value: {} } : { ok: false, code: "ArtifactNotFound", message: "ArtifactNotFound" };
  }
}
${m.noCalendars ? "export class Other extends WorkerEntrypoint {}" : `export class Calendars extends WorkerEntrypoint {
  async fetch() { return new Response(null, { status: ${m.namedStatus ?? 404} }); }
  async run(name, ctx, input) {
    if (!ctx || typeof ctx.artifact !== "string") return { ok: false, code: "InvalidContext", message: "InvalidContext" };
    ${m.noCatch ? "return await this.env.ARTIFACTS.getByName(ARTIFACT_PREFIX + ctx.artifact).op(name, ctx);" : 'try { return await this.env.ARTIFACTS.getByName(ARTIFACT_PREFIX + ctx.artifact).op(name, ctx); } catch { return { ok: false, code: "EngineUnavailable", message: "x", details: { retryable: true } }; }'}
  }
${methods}
${m.extra ? `  async ${m.extra}() { return { ok: true, value: "exposed" }; }` : ""}
}`}
export default { async fetch() { return new Response(null, { status: ${m.fetchStatus ?? 404} }); } };
`;
}

async function runtimeOf(code: string): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "calendar-release-check-"));
  try {
    writeFileSync(join(dir, MAIN), code);
    writeFileSync(join(dir, "host.mjs"), HOST_BRIDGE);
    writeFileSync(join(dir, "workerd.test.capnp"), workerdConfig({ test: { nowMs: NOW, seed: "s" } }));
    mkdirSync(join(dir, "data"));
    let served: Served;
    try {
      served = await serve(dir, "workerd.test.capnp", join(dir, "data"));
    } catch (error) {
      return ["the Worker does not start: " + (error as Error).message.split("\n")[0]];
    }
    try {
      return [...consoleProblems(code), ...(await runtimeProblems(served, NOW)).problems];
    } finally {
      await served.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function selfTest(): Promise<string> {
  const good = wranglerConfig() as Config;
  assert.deepEqual(configProblems(good), []);
  const mutants: [string, (c: Config) => void][] = [
    ["route", (c) => (c.route = "calendar.example.com/*")],
    ["routes", (c) => (c.routes = [{ pattern: "a.example.com", zone_name: "example.com" }])],
    ["custom domain", (c) => (c.routes = [{ pattern: "a.example.com", custom_domain: true }])],
    ["workers_dev true", (c) => (c.workers_dev = true)],
    ["workers_dev missing", (c) => delete c.workers_dev],
    ["preview_urls true", (c) => (c.preview_urls = true)],
    ["preview_urls missing", (c) => delete c.preview_urls],
    ["staging on workers.dev", (c) => (c.env.staging.workers_dev = true)],
    ["staging previews", (c) => delete c.env.staging.preview_urls],
    ["route in staging", (c) => (c.env.staging.routes = ["x.example.com/*"])],
    ["nested route", (c) => (c.observability.route = "x")],
    ["a second env", (c) => (c.env.production = { workers_dev: false, preview_urls: false })],
    ["no staging env", (c) => delete c.env],
    ["staging under the production name", (c) => (c.env.staging.name = WORKER_NAME)],
    ["staging without its DO binding", (c) => delete c.env.staging.durable_objects],
    ["extra DO", (c) => c.durable_objects.bindings.push({ name: "X", class_name: "Other" })],
    ["legacy class", (c) => (c.migrations = [{ tag: "v1", new_classes: ["CalendarObject"] }])],
    ["no migration", (c) => delete c.migrations],
    ["test binding var", (c) => (c.vars = { CALENDAR_TEST: "{}" })],
    ["test binding json", (c) => (c.env.staging.vars = { x: "CALENDAR_TEST" })],
    ["service binding", (c) => (c.services = [{ binding: "X", service: "y" }])],
    ["cron", (c) => (c.triggers = { crons: ["* * * * *"] })],
    ["static assets", (c) => (c.assets = { directory: "public" })],
    ["wrong main", (c) => (c.main = "worker.mjs")],
    ["wrong name", (c) => (c.name = "chiselkit-sheet")],
    ["no observability", (c) => delete c.observability],
    ["sampling everything", (c) => (c.observability.head_sampling_rate = 1)],
    ["sampling nothing", (c) => (c.observability.head_sampling_rate = 0)],
    ["staging samples everything", (c) => (c.env.staging.observability = { enabled: true, head_sampling_rate: 1 })],
    ["logs sampled at 0.5", (c) => (c.observability.logs = { head_sampling_rate: 0.5 })],
    ["traces enabled", (c) => (c.observability.traces = { enabled: true })],
    ["logpush", (c) => (c.logpush = true)],
    ["tail consumer", (c) => (c.tail_consumers = [{ service: "x" }])],
  ];
  for (const [label, change] of mutants) {
    const c = structuredClone(good);
    change(c);
    assert.ok(configProblems(c).length > 0, `the release check accepted a config with ${label}`);
  }
  const goodCode = fakeWorker();
  const goodProblems = await runtimeOf(goodCode);
  assert.deepEqual(goodProblems, [], "the reference fake Worker must pass");
  const runtime: [string, string][] = [
    ["default fetch answers 200", fakeWorker({ fetchStatus: 200 })],
    ["Calendars fetch answers 200", fakeWorker({ namedStatus: 200 })],
    ["a contract method is missing", fakeWorker({ drop: "findSlots" })],
    ["a method throws", fakeWorker({ throwIn: "expand" })],
    ["a method returns a non-envelope", fakeWorker({ raw: "describe" })],
    ["a non-contract method is exposed", fakeWorker({ extra: "call" })],
    ["a fault escapes as an exception", fakeWorker({ noCatch: true })],
    ["no Calendars entrypoint", fakeWorker({ noCalendars: true })],
    ["console logging", fakeWorker({ log: true })],
  ];
  for (const [label, code] of runtime) {
    const found = await runtimeOf(code);
    assert.ok(found.length > 0, `the release check accepted a Worker where ${label}`);
    if (process.env.RELEASE_CHECK_VERBOSE) console.log(`${label}: ${found[0]}`);
  }
  return `release check self-test OK: 1 good config and ${mutants.length} refused config mutants; 1 good Worker and ${runtime.length} refused Worker mutants (run in workerd)`;
}

// ----------------------------------------------------------------------------------------------- check

async function check(write: boolean): Promise<void> {
  const dist = at("dist", "worker");
  const local = at("dist", "workerd");
  const problems: string[] = [];
  const config = JSON.parse(readFileSync(join(dist, "wrangler.json"), "utf8")) as Config;
  problems.push(...configProblems(config));
  const code = readFileSync(join(dist, MAIN), "utf8");
  problems.push(...bundleProblems(code));
  const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8")) as { engine: string; brainCommit: string; files: Record<string, string> };
  for (const [f, digest] of Object.entries(manifest.files)) if (sha256(readFileSync(join(dist, f))) !== digest) problems.push(`dist/worker/${f} does not match manifest.json`);
  if (manifest.engine !== CONTRACT.engine || manifest.brainCommit !== CONTRACT.brainCommit) problems.push("manifest.json names another engine or Brain commit than the contract");
  for (const f of ["contract.ts", "contract.json"]) if (!readFileSync(join(dist, f)).equals(readFileSync(at("contract", f)))) problems.push(`dist/worker/${f} differs from the committed contract/${f}`);
  if (!readFileSync(join(local, MAIN)).equals(readFileSync(join(dist, MAIN)))) problems.push("dist/workerd/calendar.mjs is not the deploy bundle");
  const data = mkdtempSync(join(tmpdir(), "calendar-release-data-"));
  const tmp = mkdtempSync(join(tmpdir(), "calendar-release-art-"));
  let evidence: Record<string, unknown> = {};
  try {
    for (const f of [MAIN, "host.mjs", "workerd.test.capnp"]) copyFileSync(join(local, f), join(tmp, f));
    const served = await serve(tmp, "workerd.test.capnp", data);
    try {
      const r = await runtimeProblems(served, NOW);
      problems.push(...r.problems);
      evidence = r.evidence;
    } finally {
      await served.stop();
    }
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  const result = {
    engine: CONTRACT.engine,
    contractSha256: sha256(readFileSync(at("contract", "contract.ts"))),
    config: { name: config.name, staging: config.env.staging.name, workers_dev: false, preview_urls: false, routes: 0, durableObjects: config.durable_objects.bindings, migrations: config.migrations, observability: config.observability },
    bundle: { exports: ["CalendarObject", "Calendars", "default"], consoleCalls: 0, imports: ["cloudflare:workers"], sameAsTestArtifact: true },
    runtime: evidence,
    problems: [],
  };
  const path = at("proof", "release", "release-check.json");
  const text = stableJson(result);
  if (write) {
    mkdirSync(at("proof", "release"), { recursive: true });
    writeFileSync(path, text);
  } else {
    let old = "";
    try {
      old = readFileSync(path, "utf8");
    } catch {}
    if (old !== text) {
      console.error("proof/release/release-check.json differs from a fresh release check; run node scripts/release-check.ts --write");
      process.exit(1);
    }
  }
  console.log(`release check: passed (${METHODS.length} methods return the envelope, fetch 404 on ${HTTP_METHODS.length * PATHS.length} probes, faults become EngineUnavailable)`);
}

if (import.meta.main) {
  if (process.argv.includes("--self-test")) console.log(await selfTest());
  else await check(process.argv.includes("--write"));
}
