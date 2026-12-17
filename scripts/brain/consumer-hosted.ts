// The Brain-hosted half of the consumer proof (npm run verify:brain): runs the shared consumer script on
// Node SQLite (openNodeBrain + calendarBackend, reads through readCalendarAt) and on the hosted Worker (the
// local workerd test artifact, reads through its expand/freeBusy/findSlots/exportIcs methods) and requires
// every result to equal the committed standalone run (proof/consumer/standalone.json, written by
// scripts/consumer.ts from the packed package with no Brain): each step's changes, inverse, counts and
// digest (the standalone digest is Brain's revision digest), each refusal, every read, and the .ics round
// trip. Writes proof/consumer/hosted.json; --check fails when a fresh run differs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCalendarAt } from "../../src/brain.ts";
import { ENGINE, emptyState } from "../../src/index.ts";
import { at, stableJson } from "../lib/common.ts";
import { CONSUMER_SCRIPT } from "../lib/consumer-script.ts";
import { NOW, artifactHost, context, nodeHost, type Host } from "./hosts.ts";
import { BRAIN_SHA, linkBrain } from "./pin.ts";

linkBrain();
const check = process.argv.includes("--check");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const standalone = JSON.parse(readFileSync(at("proof", "consumer", "standalone.json"), "utf8")) as { script: { sha256: string }; result: any };
assert.equal(standalone.script.sha256, sha256(JSON.stringify(CONSUMER_SCRIPT)), "proof/consumer/standalone.json was written from another script; run node scripts/consumer.ts");
assert.equal(CONSUMER_SCRIPT.inputs.clockMs, NOW);
const S = standalone.result;
const SCRIPT = context("consumer-script");
const ROUND = context("consumer-roundtrip");

function proxy(host: Host): any {
  return new Proxy({}, { get: (_t, m: string) => (c: unknown, i: unknown) => host.call(m, i, c as never) });
}

async function runOn(host: Host, viaWorkerMethods: boolean) {
  const created = await host.call("create", { state: emptyState(CONSUMER_SCRIPT.zone) }, SCRIPT);
  assert.ok(created.ok);
  assert.equal(created.value.digest, S.created.digest, `${host.name}: created digest`);
  const steps = [];
  for (const [i, step] of CONSUMER_SCRIPT.steps.entries()) {
    const w = await host.call("apply", { requestId: i + 1, edits: step.edits }, SCRIPT);
    if (!w.ok) {
      steps.push({ name: step.name, ok: false, code: w.code, details: w.details ?? null });
      continue;
    }
    const changes = w.value.changes ? w.value.changes.edits : (await host.call("changesSince", { tx: String(Number(w.value.tx) - 1) }, SCRIPT)).value.changes[0].edits;
    steps.push({ name: step.name, ok: true, changes, previous: w.value.previous, counts: w.value.domainCounts ?? null, digest: w.value.digest });
  }
  assert.deepEqual(steps, S.steps, `${host.name}: steps differ from the standalone consumer`);
  const reads = [];
  for (const q of CONSUMER_SCRIPT.reads) {
    const { read, ...input } = q as { read: string } & Record<string, unknown>;
    const r = viaWorkerMethods ? await host.call(read, input, SCRIPT) : await readCalendarAt(proxy(host), SCRIPT, q as never);
    reads.push(r.ok ? { read, ok: true, value: r.value.value } : { read, ok: false, code: r.code });
  }
  assert.deepEqual(reads, S.reads, `${host.name}: reads differ from the standalone consumer`);
  const cal = CONSUMER_SCRIPT.roundTrip.cal;
  const exportQ = { read: "exportIcs", cal };
  const first = viaWorkerMethods ? await host.call("exportIcs", { cal }, SCRIPT) : await readCalendarAt(proxy(host), SCRIPT, exportQ as never);
  const ics = first.value.value.ics as string;
  const calendar = (await host.call("read", {}, SCRIPT)).value.state.cals[cal];
  assert.ok((await host.call("create", { state: emptyState(CONSUMER_SCRIPT.zone) }, ROUND)).ok);
  const imported = await host.call("apply", { requestId: 1, edits: [{ op: "addCalendar", id: cal, calendar }, { op: "importIcs", cal, ics }] }, ROUND);
  assert.ok(imported.ok);
  const second = viaWorkerMethods ? await host.call("exportIcs", { cal, clockMs: NOW }, ROUND) : await readCalendarAt(proxy(host), ROUND, { ...exportQ, clockMs: NOW } as never);
  const roundTrip = { cal, bytes: ics.length, sha256: sha256(ics), importedDigest: imported.value.digest, secondSha256: sha256(second.value.value.ics), fixedPoint: second.value.value.ics === ics };
  assert.deepEqual(roundTrip, S.roundTrip, `${host.name}: the .ics round trip differs from the standalone consumer`);
  const head = (await host.call("head", {}, SCRIPT)).value;
  assert.equal(head.digest, S.final.digest);
  return { head, steps: steps.length, refusals: steps.filter((s) => !s.ok).map((s: any) => s.code), reads: reads.map((r) => r.read), roundTrip };
}

const tmp = mkdtempSync(join(tmpdir(), "calendar-consumer-hosted-"));
const hosts: Host[] = [];
try {
  mkdirSync(join(tmp, "w"));
  const node = nodeHost(join(tmp, "node"), "consumer-script");
  const worker = await artifactHost(join(tmp, "w"), "consumer-script");
  hosts.push(node, worker);
  const n = await runOn(node, false);
  const w = await runOn(worker, true);
  assert.deepEqual(w, n);
  const proof = {
    brain: BRAIN_SHA,
    engine: ENGINE.version,
    standaloneEngine: S.engine,
    script: standalone.script,
    method: "The shared consumer script on Node SQLite (reads through readCalendarAt) and on the hosted Worker (the workerd test artifact; reads through its expand, freeBusy, findSlots and exportIcs methods). Every step's changes, inverse, domain counts and revision digest, the refusal, every read value and the .ics round trip equal proof/consumer/standalone.json, the packed package run with no Brain.",
    hosts: ["node", "workerd"],
    equalToStandalone: true,
    result: n,
  };
  const path = at("proof", "consumer", "hosted.json");
  const text = stableJson(proof);
  if (check) {
    let old = "";
    try {
      old = readFileSync(path, "utf8");
    } catch {}
    if (old !== text) {
      console.error("proof/consumer/hosted.json differs from a fresh run; run node scripts/brain/consumer-hosted.ts");
      process.exitCode = 1;
    }
  } else writeFileSync(path, text);
  if (!process.exitCode) console.log(`consumer (hosted): Node and the Worker reproduce the standalone consumer exactly (${n.steps} steps, ${n.reads.length} reads, .ics round trip; head ${n.head.digest.slice(0, 12)})`);
} finally {
  for (const h of hosts) await h.stop().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}
