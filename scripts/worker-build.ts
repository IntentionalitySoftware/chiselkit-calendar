// npm run build:worker: builds the hosted Calendar Worker and the local workerd test artifact. Needs the
// pinned Brain checkout (scripts/brain/pin.ts).
//   dist/worker/   the deploy artifact: calendar.mjs (one ES module), wrangler.json, contract.ts/.json, manifest.json
//   dist/workerd/  the same calendar.mjs with workerd configs host apps (CanvasView) test against:
//                  workerd.capnp (real clock) and workerd.test.capnp (fixed clock, fault injection), host.mjs
//                  (a JSON-over-HTTP host bridge to the Calendars Service Binding), contract.ts, README.md
// Nothing here deploys; the release check (scripts/release-check.ts) validates both.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build, type Plugin } from "esbuild";
import { ENGINE } from "../src/engine.ts";
import { at, sha256 } from "./lib/common.ts";
import { linkBrain } from "./brain/pin.ts";

export const WORKER_NAME = "chiselkit-calendar";
export const STAGING_NAME = "chiselkit-staging-calendar";
export const MAIN = "calendar.mjs";
export const COMPATIBILITY_DATE = "2026-11-01";
export const DURABLE_OBJECTS = { bindings: [{ name: "ARTIFACTS", class_name: "CalendarObject" }] };
/** Sampled request metadata only; the Worker itself writes no logs and no user content. */
export const OBSERVABILITY = { enabled: true, head_sampling_rate: 0.05 };

export function wranglerConfig() {
  return {
    name: WORKER_NAME,
    main: MAIN,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: [],
    workers_dev: false,
    preview_urls: false,
    no_bundle: true,
    rules: [{ type: "ESModule", globs: ["**/*.mjs"] }],
    durable_objects: DURABLE_OBJECTS,
    migrations: [{ tag: "v1", new_sqlite_classes: ["CalendarObject"] }],
    observability: OBSERVABILITY,
    env: {
      staging: { name: STAGING_NAME, workers_dev: false, preview_urls: false, durable_objects: DURABLE_OBJECTS, observability: OBSERVABILITY },
    },
  };
}

/**
 * The workerd config of the local test artifact. test: a fixed Brain clock and seed plus fault injection (never deployed).
 * probe: the release check's host, probe.mjs, which also loads the calendar module to read its classes' prototype chains.
 */
export function workerdConfig(opts: { test?: { nowMs: number; seed: string }; uniqueKey?: string; module?: string; probe?: boolean } = {}): string {
  const unique = opts.uniqueKey ?? "chiselkit-calendar-local";
  const module = opts.module ?? MAIN;
  const test = opts.test ? `,(name="CALENDAR_TEST",json=${JSON.stringify(JSON.stringify({ ...opts.test, faults: true }))})` : "";
  const hostModules = opts.probe ? `(name="probe.mjs",esModule=embed "probe.mjs"),(name="host.mjs",esModule=embed "host.mjs"),(name="${MAIN}",esModule=embed "${module}")` : `(name="host.mjs",esModule=embed "host.mjs")`;
  const direct = opts.test ? `,(name="OBJECTS",durableObjectNamespace=(className="CalendarObject",serviceName="calendar"))` : "";
  return `# Local workerd test artifact for ${ENGINE.version}. Run: workerd serve ${opts.test ? "workerd.test.capnp" : "workerd.capnp"} -d disk=<data dir>
# The calendar service is the deploy bundle (${MAIN}) unchanged; "host" stands in for a host app (CanvasView):
# it binds CALENDAR to the private Calendars entrypoint, exactly as a Service Binding would.
using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  sockets = [
    (name="http",address="127.0.0.1:8787",http=(),service="host"),
    (name="calendar-http",address="127.0.0.1:8788",http=(),service="calendar")
  ],
  services = [
    (name="disk",disk=(writable=true)),
    (name="calendar",worker=(
      compatibilityDate="${COMPATIBILITY_DATE}",
      modules=[(name="${MAIN}",esModule=embed "${module}")],
      bindings=[(name="ARTIFACTS",durableObjectNamespace="CalendarObject")${test}],
      durableObjectNamespaces=[(className="CalendarObject",uniqueKey="${unique}",enableSql=true)],
      durableObjectStorage=(localDisk="disk"))),
    (name="host",worker=(
      compatibilityDate="${COMPATIBILITY_DATE}",
      modules=[${hostModules}],
      bindings=[(name="CALENDAR",service=(name="calendar",entrypoint="Calendars")),(name="CALENDAR_DEFAULT",service="calendar")${direct}]))
  ]
);
`;
}

/** The host bridge: POST { ctx, method, input } calls env.CALENDAR[method](ctx, input) and returns its Outcome as JSON. */
export const HOST_BRIDGE = `// A stand-in host app for local tests. POST {"ctx","method","input"} -> env.CALENDAR[method](ctx, input).
// POST {"probe":{"method","path"}} -> the status the Calendars entrypoint and the default entrypoint answer to fetch.
// POST {"fault":{"artifact","kind"}} (workerd.test.capnp only) -> make that artifact's next call throw ("throw") or reset ("reset").
export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("POST a JSON body", { status: 405 });
    const body = await request.json();
    if (body.probe) {
      const req = () => new Request("https://calendar.internal" + body.probe.path, { method: body.probe.method });
      const named = await env.CALENDAR.fetch(req()).then((r) => r.status, (e) => "error: " + e.message);
      const fallback = await env.CALENDAR_DEFAULT.fetch(req()).then((r) => r.status, (e) => "error: " + e.message);
      return Response.json({ named, default: fallback });
    }
    if (body.fault) {
      if (!env.OBJECTS) return Response.json({ injected: false });
      return Response.json({ injected: await env.OBJECTS.getByName("artifact:" + body.fault.artifact).injectFault(body.fault.kind) });
    }
    if (typeof env.CALENDAR[body.method] !== "function") return Response.json({ rpc: "no such method" }, { status: 404 });
    try {
      return Response.json(await env.CALENDAR[body.method](body.ctx, body.input));
    } catch (error) {
      return Response.json({ rpc: "threw", message: String(error && error.message) }, { status: 502 });
    }
  },
};
`;

/** esbuild plugin that swaps the compiled tzdb table (used by the engine-upgrade proof to build a simulated older release). */
export function tzdbOverride(source: string): Plugin {
  return {
    name: "tzdb-override",
    setup(b) {
      b.onLoad({ filter: /tzdb\.generated\.ts$/ }, () => ({ contents: source, loader: "ts" }));
    },
  };
}

export async function bundle(outfile: string, plugins: Plugin[] = []): Promise<void> {
  await build({
    entryPoints: [at("worker", "index.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    external: ["cloudflare:workers"],
    preserveSymlinks: true,
    legalComments: "none",
    logLevel: "warning",
    plugins,
  });
}

const README = `# Local workerd test artifact: @chiselkit/calendar ${ENGINE.version}

\`calendar.mjs\` is the deploy bundle, byte for byte (see manifest.json in dist/worker). Run it with the workerd
from this repository's devDependencies (or any workerd at least as new as the compatibility date):

    npx workerd serve workerd.capnp -d disk=/tmp/calendar-data            # real clock
    npx workerd serve workerd.test.capnp -d disk=/tmp/calendar-data       # fixed clock + fault injection

Then POST {"ctx": CalendarContext, "method": "expand", "input": {...}} to http://127.0.0.1:8787/ (host.mjs). A host
app replaces the "host" service with its own Worker and binds the calendar the same way:

    bindings = [(name = "CALENDAR", service = (name = "calendar", entrypoint = "Calendars"))]

and calls \`env.CALENDAR.findSlots(ctx, input)\` with the types in contract.ts. Contexts must be fresh
(issuedAt within -30 s/+5 s of the Worker clock; workerd.test.capnp's clock is fixed at CALENDAR_TEST.nowMs).
Port 8788 serves the calendar's own default entrypoint, which answers 404 to everything.
`;

if (import.meta.main) {
  linkBrain();
  const dist = at("dist", "worker");
  const local = at("dist", "workerd");
  rmSync(dist, { recursive: true, force: true });
  rmSync(local, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  mkdirSync(local, { recursive: true });
  await bundle(join(dist, MAIN));
  writeFileSync(join(dist, "wrangler.json"), JSON.stringify(wranglerConfig(), null, 2) + "\n");
  for (const f of ["contract.ts", "contract.json"]) copyFileSync(at("contract", f), join(dist, f));
  let commit: string | null = null;
  try {
    commit = execFileSync("git", ["-C", at(), "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {}
  const files = Object.fromEntries([MAIN, "wrangler.json", "contract.ts", "contract.json"].map((f) => [f, sha256(readFileSync(join(dist, f)))]));
  writeFileSync(join(dist, "manifest.json"), JSON.stringify({ engine: ENGINE.version, brainCommit: ENGINE.brain, gitCommit: commit, files }, null, 2) + "\n");
  copyFileSync(join(dist, MAIN), join(local, MAIN));
  for (const f of ["contract.ts", "contract.json"]) copyFileSync(at("contract", f), join(local, f));
  writeFileSync(join(local, "workerd.capnp"), workerdConfig());
  writeFileSync(join(local, "workerd.test.capnp"), workerdConfig({ test: { nowMs: Date.UTC(2026, 11, 16, 12), seed: "calendar-proof" } }));
  writeFileSync(join(local, "host.mjs"), HOST_BRIDGE);
  writeFileSync(join(local, "README.md"), README);
  console.log(`build:worker: dist/worker (${MAIN} ${files[MAIN]?.slice(0, 12)}, ${readFileSync(join(dist, MAIN)).length} bytes) and dist/workerd for ${ENGINE.version}`);
}
