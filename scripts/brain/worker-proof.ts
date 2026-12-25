// The hosted Worker's own surface (npm run verify:brain), against the local workerd test artifact
// (dist/workerd, npm run build:worker) and Node SQLite running the same script:
// - the kit-owned reads (expand, freeBusy, findSlots, exportIcs) at head and at a past tx equal
//   readCalendarAt on Node, and findSlots with sources (fanned out to the source's own object) equals
//   readCalendarAcross on Node;
// - every one of the 17 contract methods answers with a value its contract output schema accepts;
// - tenancy and roles go through Brain (viewer write, other tenant, stale context, a source in another tenant);
// - the published limits hold at the Worker: maxBusySources, maxInputBytes, and the largest realistic
//   .ics import (about 1 MB, mixed Google/Outlook/Apple) fits well inside maxInputBytes.
// Writes proof/brain/worker.json; --check fails when a fresh run differs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, METHODS } from "../../contract/source.ts";
import { readCalendarAcross, readCalendarAt } from "../../src/brain.ts";
import { ENGINE, calendarKit, emptyState, utf8Length } from "../../src/index.ts";
import { at, stableJson } from "../lib/common.ts";
import { fill } from "../lib/ics-fill.ts";
import { NOW, artifactHost, context, nodeHost, type Host } from "./hosts.ts";
import { BRAIN_SHA, linkBrain } from "./pin.ts";
import { STEPS } from "./script.ts";

linkBrain();
const check = process.argv.includes("--check");
const sha = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex").slice(0, 16);
const C = "America/Chicago";
const ARTIFACT = "team-calendar";
const team = context(ARTIFACT);
const personal = context("sam-personal");

const READS = {
  expand: { window: { from: `20270118T000000@${C}`, to: `20270125T000000@${C}` } },
  freeBusy: { who: ["mailto:alex@acme.example", "room-a", "room-b"], window: { from: `20270101T000000@${C}`, to: `20270501T000000@${C}` } },
  findSlots: { window: { from: `20270405T000000@${C}`, to: `20270410T000000@${C}` }, duration: "PT1H", required: ["mailto:alex@acme.example"], optional: ["mailto:jo@acme.example", "mailto:sam@acme.example"], resources: [{ anyOf: ["room-b", "room-a"] }], bufferAfter: "PT10M", earliest: "0800", latest: "1800", maxResults: 5 },
  exportIcs: { maxBytes: 8192 },
  businessTime: {
    op: "addWorkingTime",
    calendar: { owner: "mailto:alex@acme.example", ics: [["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//chiselkit//worker proof//EN", "BEGIN:VEVENT", "UID:mlk", "DTSTAMP:20260101T000000Z", "DTSTART;VALUE=DATE:20260119", "RRULE:FREQ=YEARLY;BYMONTH=1;BYDAY=3MO", "SUMMARY:Martin Luther King Jr. Day", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n")] },
    instant: `20270115T150000@${C}`,
    duration: "PT16H",
    viewZone: "Europe/London",
  },
} as const;

function proxy(host: Host): any {
  return new Proxy({}, { get: (_t, method: string) => (c: unknown, input: unknown) => host.call(method, input, c as never) });
}
function parses(method: keyof typeof METHODS, r: any): void {
  assert.ok(r.ok, `${method}: ${JSON.stringify(r).slice(0, 300)}`);
  const p = METHODS[method].output.safeParse(r.value);
  assert.ok(p.success, `${method}: the answer does not match its contract output schema: ${JSON.stringify(p.error?.issues.slice(0, 3))}`);
}

const tmp = mkdtempSync(join(tmpdir(), "calendar-worker-proof-"));
const hosts: Host[] = [];
try {
  mkdirSync(join(tmp, "w"));
  const node = nodeHost(join(tmp, "node"), ARTIFACT);
  const worker = await artifactHost(join(tmp, "w"), ARTIFACT);
  hosts.push(node, worker);
  const out: Record<string, unknown> = {};

  // The parity script's state on both hosts, plus Sam's personal calendar as a second artifact.
  const samState = calendarKit.apply(
    emptyState(C),
    [
      { op: "addCalendar", id: "me", calendar: { name: "Sam (personal)", owner: "mailto:sam@acme.example" } },
      { op: "createEvent", uid: "dentist@sam.example", event: { cal: "me", start: `20270407T100000@${C}`, dur: "PT90M", title: "Dentist" } },
    ],
    { clockMs: NOW, seed: "s", timeZone: "UTC" },
  );
  assert.ok(samState.ok);
  for (const h of hosts) {
    assert.ok((await h.call("create", { state: emptyState(C) })).ok);
    assert.ok((await h.call("create", { state: samState.value.state }, personal)).ok);
    let id = 0;
    for (const s of STEPS) if (!s.undo) await h.call("apply", { requestId: ++id, edits: s.edits, ...(s.diffLimit !== undefined ? { diffLimit: s.diffLimit } : {}) });
  }
  const headN = await node.call("head");
  const headW = await worker.call("head");
  assert.deepEqual(headW, headN);

  // Reads: Worker methods vs readCalendarAt / readCalendarAcross on Node, at head and at tx 5.
  const reads: Record<string, unknown> = {};
  for (const atTx of [undefined, "5"]) {
    for (const [method, q] of Object.entries(READS) as [keyof typeof READS, object][]) {
      const input = { ...q, ...(atTx ? { at: atTx } : {}) };
      const w = await worker.call(method, input);
      const n = await readCalendarAt(proxy(node), team, { ...input, read: method } as never);
      assert.ok(n.ok, method);
      const expected = method === "freeBusy" || method === "findSlots" ? { ...n.value, sources: [] } : n.value;
      assert.deepEqual(w, { ok: true, value: expected }, `${method} at ${atTx ?? "head"}`);
      parses(method, w);
      reads[`${method}@${atTx ?? "head"}`] = { tx: w.value.tx, value: sha(w.value.value) };
    }
  }
  const withSam = { ...READS.findSlots, window: { from: `20270407T080000@${C}`, to: `20270407T180000@${C}` }, required: ["mailto:alex@acme.example", "mailto:sam@acme.example"], optional: ["mailto:jo@acme.example"], step: "PT30M", maxResults: 20 };
  const acrossW = await worker.call("findSlots", { ...withSam, sources: [{ ctx: personal }] });
  const acrossN = await readCalendarAcross(proxy(node), team, { ...withSam, read: "findSlots" } as never, [{ ctx: personal }]);
  assert.ok(acrossN.ok, JSON.stringify(acrossN));
  assert.deepEqual(acrossW, { ok: true, value: acrossN.value });
  parses("findSlots", acrossW);
  const alone = await worker.call("findSlots", withSam);
  const starts = (v: any) => v.value.results.map((x: any) => x.local.start);
  assert.ok(starts(acrossW.value).length < starts(alone.value).length);
  out.reads = { equalToNode: true, at: reads, across: { sources: acrossW.value.sources, teamOnly: starts(alone.value), withPersonal: starts(acrossW.value), equalToReadCalendarAcross: true } };

  // Every contract method on the Worker answers with a value its output schema accepts.
  const seen: Record<string, string> = {};
  const record = (m: keyof typeof METHODS, r: any) => {
    parses(m, r);
    seen[m] = "ok";
  };
  record("head", headW);
  record("read", await worker.call("read", { at: "3" }));
  record("describe", await worker.call("describe", { budget: 3000 }));
  record("traceInstance", await worker.call("traceInstance", { query: { uid: "standup@acme.example", recurrenceId: `20270115T093000@${C}` } }));
  record("verifyIntegrity", await worker.call("verifyIntegrity", {}));
  record("lastEdited", await worker.call("lastEdited", {}));
  record("changesSince", await worker.call("changesSince", { tx: "10" }));
  for (const m of ["expand", "freeBusy", "findSlots", "exportIcs", "businessTime"] as const) seen[m] = "ok";
  const scratch = context("scratch-calendar");
  record("create", await worker.call("create", { state: emptyState("Europe/London") }, scratch));
  const applied = await worker.call("apply", { requestId: 1, edits: [{ op: "addCalendar", id: "x", calendar: { name: "X" } }] }, scratch);
  record("apply", applied);
  record("revertTo", await worker.call("revertTo", { requestId: 2, tx: "0" }, scratch));
  record("migrate", await worker.call("migrate", { requestId: 3 }, scratch));
  record("fork", await worker.call("fork", { requestId: 4, target: context("scratch-fork") }, scratch));
  record("destroy", await worker.call("destroy", {}, context("scratch-fork")));
  assert.deepEqual(Object.keys(seen).sort(), Object.keys(METHODS).sort());
  out.methods = { schemaChecked: Object.keys(seen).sort(), migrateOnCurrentState: (await worker.call("migrate", { requestId: 5 }, scratch)).value };

  // Tenancy and roles, all decided by Brain inside the artifact's object.
  const viewer = context(ARTIFACT, "viewer");
  const otherTenant = { ...team, organization: "other-org" };
  const stale = { ...team, issuedAt: NOW - 60_000 };
  const refusals = {
    viewerApply: (await worker.call("apply", { requestId: 900, edits: [{ op: "deleteEvent", uid: "standup@acme.example" }] }, viewer)).code,
    viewerRead: (await worker.call("expand", READS.expand, viewer)).ok === true ? "ok" : "refused",
    otherTenantRead: (await worker.call("expand", READS.expand, otherTenant)).code,
    otherTenantSource: await worker.call("findSlots", { ...withSam, sources: [{ ctx: { ...personal, organization: "other-org" } }] }).then((r: any) => ({ code: r.code, source: r.details?.source })),
    staleContext: await worker.call("head", {}, stale).then((r: any) => ({ code: r.code, reason: r.details?.reason })),
    viewerMigrate: (await worker.call("migrate", { requestId: 901 }, viewer)).code ?? "ok",
  };
  for (const [k, n] of Object.entries(refusals)) {
    if (k === "viewerRead") continue;
    const nodeHas = k === "viewerApply" ? (await node.call("apply", { requestId: 900, edits: [{ op: "deleteEvent", uid: "standup@acme.example" }] }, viewer)).code : undefined;
    if (nodeHas) assert.equal(refusals.viewerApply, nodeHas);
    void n;
  }
  assert.equal(refusals.viewerApply, "RoleForbidden");
  assert.equal(refusals.viewerRead, "ok");
  assert.equal(refusals.viewerMigrate, "RoleForbidden");
  assert.equal(refusals.otherTenantRead, "TenantMismatch");
  assert.deepEqual(refusals.otherTenantSource, { code: "TenantMismatch", source: 0 });
  assert.equal(refusals.staleContext.code, "InvalidContext");
  out.tenancy = refusals;

  // Limits at the Worker.
  const tooMany = await worker.call("freeBusy", { ...READS.freeBusy, sources: Array.from({ length: LIMITS.maxBusySources + 1 }, () => ({ ctx: personal })) });
  assert.equal(tooMany.code, "QueryTooLarge");
  const sixteen = await worker.call("freeBusy", { ...READS.freeBusy, sources: Array.from({ length: LIMITS.maxBusySources }, () => ({ ctx: personal })) });
  assert.ok(sixteen.ok);
  const huge = await worker.call("apply", { requestId: 950, edits: [{ op: "addCalendar", id: "big", calendar: { name: "x".repeat(10), x: Array.from({ length: 600 }, () => "X-PAD:" + "y".repeat(8000)) } }] });
  assert.equal(huge.code, "RequestTooLarge");
  const { ics, series } = fill("mixed", LIMITS.maxIcsBytes);
  const importCtx = context("import-calendar");
  const importState = { ...emptyState(C), cals: { imported: { name: "Imported" } } };
  const request = { requestId: 1, edits: [{ op: "importIcs", cal: "imported", ics }] };
  const requestBytes = utf8Length(JSON.stringify(request));
  const importW = await worker.call("create", { state: importState }, importCtx).then(() => worker.call("apply", request, importCtx));
  const importN = await node.call("create", { state: importState }, importCtx).then(() => node.call("apply", request, importCtx));
  assert.ok(importW.ok, JSON.stringify(importW).slice(0, 300));
  assert.equal(importW.value.digest, importN.value.digest);
  out.limits = {
    maxBusySources: { limit: LIMITS.maxBusySources, atLimit: "ok", overLimit: tooMany.code, details: tooMany.details },
    maxInputBytes: { limit: LIMITS.maxInputBytes, overLimit: huge.code, details: huge.details },
    largestImport: { icsBytes: utf8Length(ics), series, requestJsonBytes: requestBytes, shareOfMaxInputBytes: Number((requestBytes / LIMITS.maxInputBytes).toFixed(3)), tx: importW.value.tx, digestEqualsNode: true, domainCounts: importW.value.domainCounts },
  };

  const proof = { brain: BRAIN_SHA, engine: ENGINE.version, clockMs: NOW, method: "Worker = the local workerd test artifact (dist/workerd) called through its Calendars Service Binding; Node = openNodeBrain with calendarBackend; both run the parity script.", result: out };
  const path = at("proof", "brain", "worker.json");
  const text = stableJson(proof);
  if (check) {
    let old = "";
    try {
      old = readFileSync(path, "utf8");
    } catch {}
    if (old !== text) {
      console.error("proof/brain/worker.json differs from a fresh run; run node scripts/brain/worker-proof.ts");
      process.exitCode = 1;
    }
  } else writeFileSync(path, text);
  if (!process.exitCode) console.log(`worker proof: ${Object.keys(READS).length} reads x 2 tx equal Node, sources fan-out equals readCalendarAcross, ${Object.keys(seen).length} methods schema-checked, tenancy and limits hold`);
} finally {
  for (const h of hosts) await h.stop().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}
