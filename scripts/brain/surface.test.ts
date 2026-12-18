// RPC allow-list test, after chiselkit-brain's tests/surface.test.ts (baf87dc), for this Worker's entrypoint and
// object (npm run verify:brain). Workers RPC exposes every name on an entrypoint's or Durable Object's prototype
// chain below the base class, including TypeScript private and protected methods; only #private members,
// instance fields and module functions stay unreachable. Every name found here must be listed. The release
// check (scripts/release-check.ts) runs the same rule against the built bundle, with the base classes included.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { build } from "esbuild";
import { METHODS } from "../../contract/contract.ts";
import { at } from "../lib/common.ts";
import { linkBrain } from "./pin.ts";

linkBrain();
const ALLOWED: Record<string, string[]> = {
  Calendars: [...METHODS, "fetch"].sort(),
  CalendarObject: ["call", "injectFault", "markTombstone", "migrate", "query", "tombstonePin"],
};

const entry = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { Calendars, CalendarObject } from ${JSON.stringify(at("worker", "index.ts"))};
export { Calendars, CalendarObject };
export class Leaky extends WorkerEntrypoint {
  call() { return "call"; }
  private helper() { return "reached"; }
  #hidden() { return "hidden"; }
}
function exposed(cls: Function, base: Function) {
  const names = new Set<string>();
  for (let p = cls.prototype; p && p !== base.prototype && p !== Object.prototype; p = Object.getPrototypeOf(p))
    for (const name of Object.getOwnPropertyNames(p)) if (name !== "constructor") names.add(name);
  return [...names].sort();
}
export default {
  async fetch() {
    return Response.json({
      Calendars: exposed(Calendars, WorkerEntrypoint),
      Leaky: exposed(Leaky, WorkerEntrypoint),
      CalendarObject: exposed(CalendarObject, DurableObject),
    });
  },
};
`;

const caller = `export default { async fetch(req, env) {
  const { target, key, name, args } = await req.json();
  if (target === "PROBE") return env.PROBE.fetch("http://probe/");
  const ns = env[target];
  const stub = key === undefined ? ns : ns.getByName(key);
  try { return Response.json({ value: (await stub[name](...args)) ?? null }); }
  catch (error) { return Response.json({ error: String(error) }); }
} };`;

const configuration = `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  sockets = [(name="http",address="127.0.0.1:0",http=(),service="caller")],
  services = [
    (name="disk",disk=(writable=true)),
    (name="calendar",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="calendar.mjs",esModule=embed "calendar.mjs")],
      bindings=[(name="ARTIFACTS",durableObjectNamespace="CalendarObject")],
      durableObjectNamespaces=[(className="CalendarObject",uniqueKey="surface-calendar",enableSql=true)],
      durableObjectStorage=(localDisk="disk"))),
    (name="caller",worker=(
      compatibilityDate="2026-11-01",
      modules=[(name="caller.mjs",esModule=embed "caller.mjs")],
      bindings=[(name="PROBE",service="calendar"),
                (name="CALENDAR",service=(name="calendar",entrypoint="Calendars")),
                (name="LEAKY",service=(name="calendar",entrypoint="Leaky")),
                (name="ARTIFACTS",durableObjectNamespace=(className="CalendarObject",serviceName="calendar"))]))
  ]
);`;

const UNKNOWN = /does not implement the method/;

test("Calendars and CalendarObject expose exactly their allow-lists over workerd", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "calendar-surface-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await build({
    stdin: { resolveDir: at(), contents: entry, loader: "ts" },
    bundle: true,
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    format: "esm",
    target: "es2022",
    external: ["cloudflare:workers"],
    preserveSymlinks: true,
    outfile: join(dir, "calendar.mjs"),
    logLevel: "silent",
  });
  writeFileSync(join(dir, "caller.mjs"), caller);
  writeFileSync(join(dir, "config.capnp"), configuration);
  const child = spawn(at("node_modules", ".bin", "workerd"), ["serve", "config.capnp", "-d", `disk=${dir}`, "--control-fd", "3"], { cwd: dir, stdio: ["ignore", "ignore", "inherit", "pipe"] });
  t.after(async () => {
    const ended = once(child, "exit");
    child.kill();
    await ended;
  });
  const port = await Promise.race([once(child.stdio[3] as Readable, "data").then(([data]) => JSON.parse(String(data)).port as number), once(child, "exit").then(() => 0)]);
  assert.ok(port);
  const rpc = async (target: string, name: string, args: unknown[] = [], key?: string): Promise<any> =>
    (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify({ target, key, name, args }) })).json();

  const found: Record<string, string[]> = await rpc("PROBE", "");
  assert.deepEqual(found.Leaky, ["call", "helper"], "the check sees a TypeScript private method and not a #private one");
  for (const [name, allowed] of Object.entries(ALLOWED)) assert.deepEqual(found[name], allowed, `${name} exposes only its allow-list; move helpers to module functions or #private`);

  const internals = ["env", "ctx", "run", "brainCall", "readCall", "route", "brain", "trip", "state", "bindings", "options", "fault", "store", "artifact", "tombstoneRegistry", "cloudflareStorage", "#state", "#brain", "#trip", "#store", "#artifact"];
  for (const [label, target, key] of [["Calendars", "CALENDAR", undefined], ["CalendarObject", "ARTIFACTS", "artifact:probe"], ["CalendarObject registry", "ARTIFACTS", "tombstone:probe"]] as const)
    for (const name of internals) assert.match((await rpc(target, name, [], key)).error ?? "", UNKNOWN, `${label}.${name} is unreachable`);
  for (const name of ["call", "query", "injectFault", "markTombstone", "tombstonePin", "submitJob", "jobStatus"]) assert.match((await rpc("CALENDAR", name, [{}, {}])).error ?? "", UNKNOWN, `Calendars.${name} is unreachable`);
  assert.deepEqual(await rpc("LEAKY", "helper"), { value: "reached" }, "control: a TypeScript private method is callable");
  assert.match((await rpc("LEAKY", "#hidden")).error, UNKNOWN);
});
