// Brain hosts for the proofs: Node SQLite (openNodeBrain) and a private workerd service running BrainObject with
// the calendar backend. Both use a fixed clock and seed so every digest and receipt is reproducible.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { CallerContext } from "@chiselkit/brain";
import { openNodeBrain } from "@chiselkit/brain/node";
import { build } from "esbuild";
import { calendarBackend } from "../../src/brain.ts";
import { at } from "../lib/common.ts";

/** Brain clock for every host: 2026-12-16T12:00:00Z. Contexts are issued at the same instant. */
export const NOW = Date.UTC(2026, 11, 16, 12);
export const SEED = "calendar-proof";
export const options = { backend: calendarBackend, now: () => NOW, seed: () => SEED, timeZone: "UTC" };

export function context(artifact: string, role: CallerContext["role"] = "editor"): CallerContext {
  return { version: 1, issuedAt: NOW, organization: "acme", canvas: "planning", artifact, actor: { kind: "agent", id: "planner", label: "Planner" }, role };
}

export type Call = (method: string, input?: unknown, ctx?: CallerContext) => Promise<any>;
export type Host = { name: string; call: Call; restart(): Promise<void>; stop(): Promise<void>; pid?: () => number | undefined };

export function nodeHost(directory: string, artifact: string): Host {
  let brain = openNodeBrain({ ...options, directory });
  return {
    name: "node",
    call: (method, input = {}, ctx = context(artifact)) => (brain as any)[method](ctx, input),
    async restart() {
      await brain.close();
      brain = openNodeBrain({ ...options, directory });
    },
    async stop() {
      await brain.close();
    },
  };
}

const configuration = (unique: string, v8Flags: string[]) => `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  v8Flags = [${v8Flags.map((f) => JSON.stringify(f)).join(",")}],
  sockets = [(name="http",address="127.0.0.1:0",http=(),service="caller")],
  services = [
    (name="disk",disk=(writable=true)),
    (name="brain",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="brain.mjs",esModule=embed "brain.mjs")],
      bindings=[(name="ARTIFACTS",durableObjectNamespace="CalendarObject")],
      durableObjectNamespaces=[(className="CalendarObject",uniqueKey="${unique}",enableSql=true)],
      durableObjectStorage=(localDisk="disk"))),
    (name="caller",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="caller.mjs",esModule=embed "caller.mjs")],
      bindings=[(name="BRAIN",service=(name="brain",entrypoint="CalendarService"))]))
  ]
);`;

// BrainObject with the calendar backend and the proof clock. CalendarService routes like Brain's BrainService
// (artifact or fork target) but leaves the context check to the artifact, which uses the injected clock.
const worker = (variant: "binding" | "plainJsonBackend") => `
import { WorkerEntrypoint } from "cloudflare:workers";
import { BrainObject } from "@chiselkit/brain/cloudflare";
import { jsonBackend } from "@chiselkit/brain";
import { calendarBackend } from "./src/brain.ts";
import { calendarKit, transitionEdits } from "./src/index.ts";
const backend = ${variant === "binding" ? "calendarBackend" : "{ ...jsonBackend(calendarKit), transition: (a, b) => transitionEdits(a, b) }"};
export class CalendarObject extends BrainObject {
  constructor(ctx, env) { super(ctx, env, { backend, now: () => ${NOW}, seed: () => "${SEED}", timeZone: "UTC" }); }
}
export class CalendarService extends WorkerEntrypoint {
  async call(ctx, method, input = {}) {
    const id = method === "fork" ? input?.target?.artifact : ctx?.artifact;
    if (typeof id !== "string") return { ok: false, code: "InvalidContext", message: "InvalidContext", details: { reason: "shape" } };
    return this.env.ARTIFACTS.getByName("artifact:" + id).call(ctx, method, input);
  }
}
export default { async fetch() { return new Response(null, { status: 404 }); } };
`;

/** Bundle the private worker. variant "plainJsonBackend" swaps in jsonBackend(calendarKit) unchanged (measurement only). */
export async function bundleWorker(dir: string, unique: string, v8Flags: string[] = [], variant: "binding" | "plainJsonBackend" = "binding"): Promise<number> {
  const result = await build({
    stdin: { resolveDir: at(), contents: worker(variant), loader: "js" },
    bundle: true,
    platform: "browser",
    format: "esm",
    external: ["cloudflare:workers"],
    outfile: join(dir, "brain.mjs"),
    logLevel: "silent",
    metafile: true,
  });
  writeFileSync(join(dir, "config.capnp"), configuration(unique, v8Flags));
  writeFileSync(join(dir, "caller.mjs"), `export default { async fetch(req, env) { const { ctx, method, input } = await req.json(); return Response.json(await env.BRAIN.call(ctx, method, input)); } }`);
  return Object.values(result.metafile.outputs).reduce((n, o) => n + o.bytes, 0);
}

/**
 * The hosted Worker as host apps run it: the local workerd test artifact (dist/workerd, npm run build:worker)
 * with its fixed-clock config, called through the Calendars Service Binding by the artifact's host bridge.
 * module swaps calendar.mjs for another bundle (the engine-upgrade proof's simulated older release).
 */
export async function artifactHost(dir: string, artifact: string, module?: string): Promise<Host & { fault(artifact: string, kind: "throw" | "reset"): Promise<boolean>; use(module: string): Promise<void> }> {
  const { serve, hostCall } = await import("../release-check.ts");
  mkdirSync(join(dir, "data"), { recursive: true });
  for (const f of ["host.mjs", "workerd.test.capnp"]) copyFileSync(at("dist", "workerd", f), join(dir, f));
  const install = (m: string) => copyFileSync(m, join(dir, "calendar.mjs"));
  install(module ?? at("dist", "workerd", "calendar.mjs"));
  let served = await serve(dir, "workerd.test.capnp", join(dir, "data"));
  const rpc = (body: unknown) => hostCall(served.port)(body);
  const name = (m: string) => (m === "trace" ? "traceInstance" : m);
  return {
    name: "workerd",
    call: (method, input = {}, ctx = context(artifact)) => rpc({ ctx, method: name(method), input }),
    async fault(target, kind) {
      return (await rpc({ fault: { artifact: target, kind } })).injected === true;
    },
    async restart() {
      await served.stop();
      served = await serve(dir, "workerd.test.capnp", join(dir, "data"));
    },
    async use(m) {
      await served.stop();
      install(m);
      served = await serve(dir, "workerd.test.capnp", join(dir, "data"));
    },
    stop: () => served.stop(),
  };
}

export async function workerdHost(dir: string, artifact: string, quiet = false): Promise<Host> {
  let child: ChildProcess | undefined;
  let port = 0;
  const serve = async () => {
    const c = spawn(at("node_modules", ".bin", "workerd"), ["serve", "config.capnp", "-d", `disk=${dir}`, "--control-fd", "3"], { cwd: dir, stdio: ["ignore", "ignore", quiet ? "ignore" : "inherit", "pipe"] });
    const stream = c.stdio[3] as Readable;
    port = await Promise.race([once(stream, "data").then(([data]) => JSON.parse(String(data)).port as number), once(c, "exit").then(() => 0)]);
    assert.ok(port, "workerd did not start");
    child = c;
  };
  await serve();
  const stop = async () => {
    if (!child) return;
    const c = child;
    child = undefined;
    if (c.exitCode !== null || c.signalCode !== null) return;
    const ended = once(c, "exit");
    c.kill();
    await ended;
  };
  return {
    name: "workerd",
    async call(method, input = {}, ctx = context(artifact)) {
      const response = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify({ ctx, method, input }) });
      return response.json();
    },
    async restart() {
      await stop();
      await serve();
    },
    stop,
    pid: () => child?.pid,
  };
}
