// RPC surface regression test (npm run verify:brain), against the local workerd test artifact (dist/workerd,
// npm run build:worker) holding a real calendar. workerd exposes every method on an exported class's
// prototype chain, so 1.0.0's TypeScript-private helpers (run, brainCall, readCall) were callable through the
// Calendars binding, and run handed a caller's callback the artifact's Durable Object stub, which answered
// Brain's tombstone registry (markTombstone, tombstonePin) around the entrypoint's checks. This test calls
// those names and others outside the contract:
// - over the Calendars Service Binding, each with the arguments the 1.0.0 helper took (run with a callback);
// - on the artifact's own object stub, the stub run used to leak (here from the test-only OBJECTS binding),
//   including the tombstone registry, which only tombstone:<id> objects answer;
// - on the artifact's tombstone:<id> registry object, the artifact methods;
// and requires every one to be refused with nothing written: the head digest, an expand and the registry are
// unchanged afterwards. Then workerd restarts and both objects are woken cold through idFromString, so they
// have no ctx.id.name for the rest of their lifetime: the artifact must still refuse the tombstone registry
// (Brain's gate falls back to the tables the object holds) and stay readable, and destroy (through the
// contract) must still tombstone the calendar through the nameless registry.
// Writes proof/brain/rpc-surface.json; --check fails when a fresh run differs.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { METHODS } from "../../contract/source.ts";
import { ENGINE, emptyState } from "../../src/index.ts";
import { at, sha256, stableJson } from "../lib/common.ts";
import { hostCall, PROBE_HOST, serve } from "../release-check.ts";
import { MAIN, workerdConfig } from "../worker-build.ts";
import { NOW, SEED, context } from "./hosts.ts";
import { BRAIN_SHA, linkBrain } from "./pin.ts";

linkBrain();
const check = process.argv.includes("--check");
const C = "America/Chicago";
const ARTIFACT = "rpc-surface";
const ctx = context(ARTIFACT, "manager");
const pin = { organization: ctx.organization, canvas: ctx.canvas, artifact: ARTIFACT };
const WINDOW = { window: { from: `20270104T000000@${C}`, to: `20270111T000000@${C}` } };
const DESTROY = { requestId: 99 };

/** [name, arguments]: "$callback" becomes a function that records being called and tries the stub it is handed. */
const OVER_BINDING: [string, unknown[]][] = [
  ["run", ["destroy", ctx, DESTROY, "$callback"]],
  ["run", ["head", ctx, {}, "$callback"]],
  ["brainCall", ["destroy", ctx, DESTROY]],
  ["brainCall", ["jobStatus", ctx, { job: "j" }]],
  ["readCall", ["expand", ctx, WINDOW]],
  ["tombstonePin", []],
  ["markTombstone", [pin]],
  ["call", [ctx, "destroy", DESTROY]],
  ["query", [ctx, { read: "expand", ...WINDOW }]],
  ["injectFault", ["throw"]],
  ["submitJob", [ctx, {}]],
  ["trace", [ctx, {}]],
  ["brain", []],
  ["trip", []],
  ["alarm", []],
  ["env", []],
];
const ON_ARTIFACT_OBJECT: [string, unknown[]][] = [
  ["run", ["destroy", ctx, DESTROY, "$callback"]],
  ["brainCall", ["destroy", ctx, DESTROY]],
  ["readCall", ["expand", ctx, WINDOW]],
  ["tombstonePin", []],
  ["markTombstone", [pin]],
  ["brain", []],
  ["trip", []],
  ["state", []],
  ["bindings", []],
  ["store", []],
  ["alarm", []],
];
const ON_TOMBSTONE_OBJECT: [string, unknown[]][] = [
  ["call", [ctx, "destroy", DESTROY]],
  ["query", [ctx, { read: "expand", ...WINDOW }]],
  ["migrate", [ctx, {}]],
  ["injectFault", ["throw"]],
];

const dir = mkdtempSync(join(tmpdir(), "calendar-rpc-surface-"));
let stop = async () => {};
try {
  for (const f of [MAIN, "host.mjs"]) copyFileSync(at("dist", "workerd", f), join(dir, f));
  writeFileSync(join(dir, "probe.mjs"), PROBE_HOST);
  writeFileSync(join(dir, "workerd.test.capnp"), workerdConfig({ test: { nowMs: NOW, seed: SEED }, probe: true }));
  mkdirSync(join(dir, "data"));
  let served = await serve(dir, "workerd.test.capnp", join(dir, "data"));
  stop = () => served.stop();
  let host = hostCall(served.port);
  const call = (method: string, input: unknown = {}) => host({ ctx, method, input });

  const created = await call("create", { state: emptyState(C) });
  assert.ok(created.ok, JSON.stringify(created));
  const applied = await call("apply", {
    requestId: 1,
    edits: [
      { op: "addCalendar", id: "team", calendar: { name: "Team" } },
      { op: "createEvent", uid: "standup", event: { cal: "team", start: `20270104T091500@${C}`, dur: "PT15M", title: "Stand-up", rrule: { freq: "WEEKLY", byday: ["MO", "TU", "WE", "TH", "FR"] } } },
    ],
  });
  assert.ok(applied.ok, JSON.stringify(applied));
  const observe = async () => {
    const head = await call("head");
    const expand = await call("expand", WINDOW);
    const registry = await host({ rpc: { via: "object", object: "tombstone:" + ARTIFACT, name: "tombstonePin", args: [] } });
    assert.ok(head.ok && expand.ok && registry.outcome === "returned", JSON.stringify({ head, expand, registry }).slice(0, 400));
    return { head: { tx: head.value.tx, digest: head.value.digest }, expand: sha256(stableJson(expand.value.value)).slice(0, 16), tombstone: registry.value };
  };
  const before = await observe();

  const attempts: Record<string, Record<string, unknown>> = { binding: {}, artifactObject: {}, tombstoneObject: {} };
  const attempt = async (group: string, via: "binding" | "object", object: string | undefined, list: [string, unknown[]][]) => {
    for (const [name, args] of list) {
      const r = await host({ rpc: { via, object, name, args } });
      const key = `${name}(${args.map((a) => (a === ctx ? "ctx" : typeof a === "string" ? a : JSON.stringify(a))).join(", ")})`;
      attempts[group]![key] = { refused: r.outcome === "threw", message: r.message ?? null, callbackRan: r.invoked?.length > 0 };
      assert.equal(r.outcome, "threw", `${key} answered on ${via === "binding" ? "the Calendars binding" : object}: ${JSON.stringify(r).slice(0, 300)}`);
      assert.deepEqual(r.invoked, [], `${key}: the callback ran`);
    }
  };
  await attempt("binding", "binding", undefined, OVER_BINDING);
  await attempt("artifactObject", "object", "artifact:" + ARTIFACT, ON_ARTIFACT_OBJECT);
  await attempt("tombstoneObject", "object", "tombstone:" + ARTIFACT, ON_TOMBSTONE_OBJECT);

  const after = await observe();
  assert.deepEqual(after, before, "a refused call changed the calendar");
  assert.equal(after.tombstone, null);

  // Cold wake through idFromString: no ctx.id.name. The registry is woken first, so destroy later runs through it nameless.
  await served.stop();
  served = await serve(dir, "workerd.test.capnp", join(dir, "data"));
  host = hostCall(served.port);
  const nameless: Record<string, unknown> = {};
  const wakeRegistry = await host({ rpc: { via: "object", object: "tombstone:" + ARTIFACT, name: "tombstonePin", args: [], nameless: true } });
  assert.deepEqual(wakeRegistry, { outcome: "returned", value: null, invoked: [] }, "a nameless registry must answer tombstonePin");
  nameless["tombstone:tombstonePin()"] = { refused: false, value: wakeRegistry.value };
  for (const [name, args] of [["markTombstone", [pin]], ["tombstonePin", []]] as [string, unknown[]][]) {
    const r = await host({ rpc: { via: "object", object: "artifact:" + ARTIFACT, name, args, nameless: true } });
    const key = `artifact:${name}(${args.map((a) => JSON.stringify(a)).join(", ")})`;
    nameless[key] = { refused: r.outcome === "threw", message: r.message ?? null };
    assert.equal(r.outcome, "threw", `${key} answered on a nameless artifact object: ${JSON.stringify(r).slice(0, 300)}`);
  }
  const afterNameless = await observe();
  assert.deepEqual(afterNameless, before, "the calendar changed after the nameless attempts");

  // The contract still works after the attempts, including destroy, which writes through the tombstone registry.
  const answered: Record<string, string> = {};
  for (const method of ["head", "read", "expand", "freeBusy", "exportIcs", "describe", "verifyIntegrity", "lastEdited", "changesSince"] as const) {
    const input = method === "expand" ? WINDOW : method === "freeBusy" ? { who: ["mailto:alex@acme.example"], ...WINDOW } : method === "describe" ? { budget: 2000 } : method === "changesSince" ? { tx: "0" } : {};
    const r = await call(method, input);
    answered[method] = r.ok ? "ok" : r.code;
    assert.ok(r.ok, `${method} after the attempts: ${JSON.stringify(r).slice(0, 300)}`);
  }
  const destroyed = await call("destroy", {});
  assert.ok(destroyed.ok, JSON.stringify(destroyed));
  const registry = await host({ rpc: { via: "object", object: "tombstone:" + ARTIFACT, name: "tombstonePin", args: [] } });
  const gone = await call("head");
  assert.deepEqual(registry.value, pin, "destroy did not record the tombstone in the registry");
  assert.equal(gone.code, "Deleted");

  const proof = {
    brain: BRAIN_SHA,
    engine: ENGINE.version,
    clockMs: NOW,
    method: "The local workerd test artifact (dist/workerd) with the release check's probe host: every name is called over the Calendars Service Binding or on a Durable Object stub from the test-only OBJECTS binding (standing in for a leaked stub), on a calendar with two edits; then, after a restart, on objects woken through idFromString (no ctx.id.name).",
    contractMethods: Object.keys(METHODS).length,
    before,
    attempts,
    after,
    namelessWake: nameless,
    afterNamelessWake: afterNameless,
    contractAfterAttempts: answered,
    destroyAfterAttempts: { destroyed: destroyed.value, registryPin: registry.value, headAfter: gone.code },
  };
  const path = at("proof", "brain", "rpc-surface.json");
  const text = stableJson(proof);
  if (check) {
    let old = "";
    try {
      old = readFileSync(path, "utf8");
    } catch {}
    if (old !== text) {
      console.error("proof/brain/rpc-surface.json differs from a fresh run; run node scripts/brain/rpc-surface.ts");
      process.exitCode = 1;
    }
  } else writeFileSync(path, text);
  const n = OVER_BINDING.length + ON_ARTIFACT_OBJECT.length + ON_TOMBSTONE_OBJECT.length + 2;
  if (!process.exitCode) console.log(`rpc surface: ${n} calls outside the contract refused (${OVER_BINDING.length} on the binding, ${ON_ARTIFACT_OBJECT.length + ON_TOMBSTONE_OBJECT.length} on object stubs, 2 on an artifact woken through idFromString), no callback ran, nothing written; the contract and destroy still work, also through a nameless registry`);
} finally {
  await stop().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
