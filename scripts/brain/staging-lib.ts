// The Cloudflare staging proof's shared harness. scripts/brain/staging-host.ts runs it inside the deployed
// throwaway host Worker (chiselkit-staging-calendar-host), which reaches the calendar Worker only through its
// Calendars Service Binding; scripts/brain/staging.ts runs the same functions against the local workerd test
// artifact for reference. Runtime-agnostic: Web APIs only (crypto.subtle, performance), no Node imports.
import { emptyState, type Edit } from "../../src/index.ts";
import { CONSUMER_SCRIPT } from "../lib/consumer-script.ts";

export type Role = "viewer" | "editor" | "manager" | "system";
export type Ctx = { version: 1; issuedAt: number; organization: string; canvas: string; artifact: string; actor: { kind: "agent"; id: string; label: string }; role: Role };
export type Call = (method: string, input: unknown, ctx: Ctx) => Promise<any>;
export type MakeCtx = (artifact: string, role?: Role, organization?: string) => Ctx;

const C = "America/Chicago";
/** The consumer script's clock (2026-12-16T12:00Z). Every exportIcs passes it, so DTSTAMP matches the standalone run. */
export const SCRIPT_CLOCK = CONSUMER_SCRIPT.inputs.clockMs;

export function contexts(now: () => number): MakeCtx {
  return (artifact, role = "editor", organization = "acme") => ({ version: 1, issuedAt: now(), organization, canvas: "planning", artifact, actor: { kind: "agent", id: "planner", label: "Planner" }, role });
}

export async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]));
  return value;
}
/** Same bytes as scripts/lib/common.ts stableJson (the committed proofs' format). */
export const stableJson = (value: unknown) => JSON.stringify(sortKeys(value), null, 2) + "\n";

/**
 * The shared consumer script (scripts/lib/consumer-script.ts) through the Worker's own methods, exactly as
 * scripts/brain/consumer-hosted.ts runs it, except that every exportIcs passes the script clock: on a real
 * Brain clock the default DTSTAMP is the revision clock, which is the only clock-dependent output.
 */
export async function consumerRun(call: Call, ctx: MakeCtx, suffix: string) {
  const SCRIPT = "consumer-script-" + suffix;
  const ROUND = "consumer-roundtrip-" + suffix;
  const created = await call("create", { state: emptyState(CONSUMER_SCRIPT.zone) }, ctx(SCRIPT));
  if (!created.ok) throw new Error("create: " + created.code);
  const steps: unknown[] = [];
  for (const [i, step] of CONSUMER_SCRIPT.steps.entries()) {
    const w = await call("apply", { requestId: i + 1, edits: step.edits }, ctx(SCRIPT));
    if (!w.ok) {
      steps.push({ name: step.name, ok: false, code: w.code, details: w.details ?? null });
      continue;
    }
    const changes = w.value.changes ? w.value.changes.edits : (await call("changesSince", { tx: String(Number(w.value.tx) - 1) }, ctx(SCRIPT))).value.changes[0].edits;
    steps.push({ name: step.name, ok: true, changes, previous: w.value.previous, counts: w.value.domainCounts ?? null, digest: w.value.digest });
  }
  const reads: unknown[] = [];
  for (const q of CONSUMER_SCRIPT.reads) {
    const { read, ...input } = q as { read: string } & Record<string, unknown>;
    const r = await call(read, read === "exportIcs" ? { ...input, clockMs: SCRIPT_CLOCK } : input, ctx(SCRIPT));
    reads.push(r.ok ? { read, ok: true, value: r.value.value } : { read, ok: false, code: r.code });
  }
  const cal = CONSUMER_SCRIPT.roundTrip.cal;
  const first = await call("exportIcs", { cal, clockMs: SCRIPT_CLOCK }, ctx(SCRIPT));
  const ics = first.value.value.ics as string;
  const revisionClock = await call("exportIcs", { cal }, ctx(SCRIPT));
  const stamp = (t: string) => t.replace(/^DTSTAMP:[0-9TZ]+\r?$/gm, "DTSTAMP:*");
  const calendar = (await call("read", {}, ctx(SCRIPT))).value.state.cals[cal];
  const roundCreated = await call("create", { state: emptyState(CONSUMER_SCRIPT.zone) }, ctx(ROUND));
  if (!roundCreated.ok) throw new Error("create round trip: " + roundCreated.code);
  const imported = await call("apply", { requestId: 1, edits: [{ op: "addCalendar", id: cal, calendar }, { op: "importIcs", cal, ics }] }, ctx(ROUND));
  if (!imported.ok) throw new Error("import: " + imported.code);
  const second = await call("exportIcs", { cal, clockMs: SCRIPT_CLOCK }, ctx(ROUND));
  const roundTrip = { cal, bytes: ics.length, sha256: await sha256(ics), importedDigest: imported.value.digest, secondSha256: await sha256(second.value.value.ics), fixedPoint: second.value.value.ics === ics };
  const head = (await call("head", {}, ctx(SCRIPT))).value;
  return {
    result: { created: { digest: created.value.digest }, steps, reads, roundTrip, final: { digest: head.digest } },
    head: { tx: head.tx, engine: head.engine },
    revisionClockExport: { ok: revisionClock.ok === true, sameExceptDtstamp: revisionClock.ok === true && stamp(revisionClock.value.value.ics) === stamp(ics), sameBytes: revisionClock.ok === true && revisionClock.value.value.ics === ics },
    artifacts: [SCRIPT, ROUND],
  };
}

const code = (r: any) => (r?.ok ? "ok" : (r?.code ?? (r?.rpc ? "rpc:" + r.rpc : "none")));

/** The Brain methods the consumer script does not exercise, over RPC, on the consumer artifact after consumerRun. Results carry no clock. */
export async function rpcChecks(call: Call, ctx: MakeCtx, suffix: string, run: Awaited<ReturnType<typeof consumerRun>>) {
  const SCRIPT = "consumer-script-" + suffix;
  const FORK = "consumer-fork-" + suffix;
  const steps = run.result.steps as { ok: boolean; changes?: unknown; digest?: string }[];
  const out: Record<string, unknown> = {};
  const trace = await call("traceInstance", { query: { uid: "standup@acme.example", recurrenceId: `20270115T093000@${C}` } }, ctx(SCRIPT));
  out.traceInstance = trace.ok ? { ok: true, value: trace.value } : { ok: false, code: trace.code };
  const since = await call("changesSince", { tx: "0" }, ctx(SCRIPT));
  out.changesSince = since.ok
    ? { ok: true, tx: since.value.tx, sets: since.value.changes.length, txs: since.value.changes.map((c: any) => c.tx), equalToApplyChanges: JSON.stringify(since.value.changes.map((c: any) => c.edits)) === JSON.stringify(steps.filter((s) => s.ok).map((s) => s.changes)), sha256: await sha256(stableJson(since.value.changes)) }
    : { ok: false, code: since.code };
  const edited = await call("lastEdited", {}, ctx(SCRIPT));
  out.lastEdited = edited.ok ? { ok: true, tx: edited.value.tx, actor: edited.value.actor } : { ok: false, code: edited.code };
  const forked = await call("fork", { requestId: 100, target: ctx(FORK) }, ctx(SCRIPT));
  const forkHead = await call("head", {}, ctx(FORK));
  const forkExpand = await call("expand", CONSUMER_SCRIPT.reads[0], ctx(FORK));
  const scriptExpand = (run.result.reads[0] as { value: unknown }).value;
  out.fork = forked.ok
    ? { ok: true, value: forked.value, headDigest: forkHead.value?.digest, digestIsSourceHead: forked.value.digest === run.result.final.digest && forkHead.value?.digest === run.result.final.digest, expandEqualsSource: forkExpand.ok && JSON.stringify(forkExpand.value.value) === JSON.stringify(scriptExpand) }
    : { ok: false, code: forked.code };
  const reverted = await call("revertTo", { requestId: 101, tx: "2" }, ctx(SCRIPT));
  out.revertTo = reverted.ok
    ? { ok: true, tx: reverted.value.tx, digest: reverted.value.digest, digestEqualsTx2: reverted.value.digest === steps[1]?.digest, changes: await sha256(stableJson(reverted.value.changes ?? null)), previous: await sha256(stableJson(reverted.value.previous ?? null)) }
    : { ok: false, code: reverted.code, details: reverted.details ?? null };
  const retried = await call("revertTo", { requestId: 101, tx: "2" }, ctx(SCRIPT));
  out.revertToRetry = { code: code(retried), sameReceipt: retried.ok && reverted.ok && retried.value.tx === reverted.value.tx && retried.value.digest === reverted.value.digest };
  const atTx2 = await call("expand", { ...CONSUMER_SCRIPT.reads[0], at: "2" }, ctx(SCRIPT));
  const afterRevert = await call("expand", CONSUMER_SCRIPT.reads[0], ctx(SCRIPT));
  out.revertExpandEqualsTx2 = atTx2.ok && afterRevert.ok && JSON.stringify(atTx2.value.value) === JSON.stringify(afterRevert.value.value);
  const destroyed = await call("destroy", {}, ctx(FORK, "manager"));
  const afterDestroy = await call("head", {}, ctx(FORK));
  const recreate = await call("create", { state: emptyState(C) }, ctx(FORK));
  out.destroy = { code: code(destroyed), value: destroyed.ok ? destroyed.value : (destroyed.details ?? null), headAfter: code(afterDestroy), recreateAfter: code(recreate) };
  // Boundaries over the binding: bad and stale contexts, another tenant, a viewer write, an input over maxInputBytes.
  out.refusals = {
    badContext: code(await call("head", {}, { version: 1 } as unknown as Ctx)),
    staleContext: code(await call("head", {}, { ...ctx(SCRIPT), issuedAt: ctx(SCRIPT).issuedAt - 120_000 })),
    otherTenant: code(await call("head", {}, ctx(SCRIPT, "editor", "other-org"))),
    viewerApply: code(await call("apply", { requestId: 900, edits: [{ op: "addCalendar", id: "v", calendar: { name: "V" } }] }, ctx(SCRIPT, "viewer"))),
    inputOver4MiB: code(await call("apply", { requestId: 901, edits: [{ op: "addCalendar", id: "big", calendar: { name: "x".repeat(4_200_000) } }] }, ctx(SCRIPT))),
  };
  return out;
}

/** Destroy every artifact a run created (tombstones; the namespace is deleted at teardown anyway). */
export async function destroyAll(call: Call, ctx: MakeCtx, artifacts: string[]) {
  const out: Record<string, string> = {};
  for (const a of artifacts) out[a] = code(await call("destroy", {}, ctx(a, "manager")));
  return out;
}

// ----------------------------------------------------------------------------------------- measurement

/** Edit i of the M4 measurement workload (scripts/brain/measure-lib.ts edit; staging.ts checks they are equal). */
export function measureEdit(i: number): Edit[] {
  const feb = [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 15, 16, 17, 18, 19, 22, 23, 24, 25, 26];
  const jan = [4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 18, 19, 20, 21, 22, 25, 26, 27, 28, 29];
  const d = (n: number) => String(n).padStart(2, "0");
  const rid = `202701${d(jan[i % jan.length] as number)}T093000@${C}`;
  const fday = d(feb[i % feb.length] as number);
  switch (i % 4) {
    case 0:
      return [{ op: "moveInstance", uid: "standup@acme.example", recurrenceId: `202702${fday}T093000@${C}`, start: `202702${fday}T111500@${C}` }];
    case 1:
      return [{ op: "updateEvent", uid: "standup@acme.example", scope: "series", patch: { title: `Stand-up v${i}` } }];
    case 2:
      return [{ op: "createEvent", uid: `one-off-${i}@acme.example`, event: { cal: "cal0", start: `20270310T${String(8 + (i % 9)).padStart(2, "0")}0000@${C}`, dur: "PT30M", title: `One-off ${i}`, res: ["room-a"] } }];
    default:
      return [{ op: "updateEvent", uid: "standup@acme.example", scope: "instance", recurrenceId: rid, patch: { desc: `notes ${i}` } }];
  }
}

export type Sample = { ms: number; code: string };
async function timed(f: () => Promise<any>): Promise<Sample> {
  const t = performance.now();
  let r: any;
  try {
    r = await f();
  } catch (error) {
    return { ms: performance.now() - t, code: "threw:" + String((error as Error)?.message ?? error).slice(0, 120) };
  }
  const ms = performance.now() - t;
  return { ms, code: r?.ok ? "ok" : String(r?.code ?? "none") + (r?.details?.reason ? ":" + r.details.reason : "") };
}

/** The M4 per-size sequence (scripts/brain/measure.ts run): create, 10 heads, 63 applies (first 3 dropped), 5 reads, 5 verifyIntegrity. */
export async function setupMeasured(call: Call, ctx: MakeCtx, artifact: string, checkpointJson: string) {
  const state = JSON.parse(checkpointJson);
  const create = await timed(() => call("create", { state }, ctx(artifact)));
  const heads: Sample[] = [];
  for (let i = 0; i < 10; i++) heads.push(await timed(() => call("head", {}, ctx(artifact))));
  const applies: Sample[] = [];
  for (let i = 0; i < 63; i++) {
    const s = await timed(() => call("apply", { requestId: i + 1, edits: measureEdit(i) }, ctx(artifact)));
    if (i >= 3) applies.push(s);
  }
  const reads: Sample[] = [];
  for (let i = 0; i < 5; i++) reads.push(await timed(() => call("read", {}, ctx(artifact))));
  const verifies: Sample[] = [];
  for (let i = 0; i < 5; i++) verifies.push(await timed(() => call("verifyIntegrity", {}, ctx(artifact))));
  const head = await call("head", {}, ctx(artifact));
  return { artifact, create, heads, applies, reads, verifies, headTx: head.ok ? head.value.tx : null };
}

/** First call after the object was evicted (or the process restarted): a read (Brain read, the whole state) then a warm read. */
export async function coldRead(call: Call, ctx: MakeCtx, artifact: string) {
  const cold = await timed(() => call("read", {}, ctx(artifact)));
  const warm = await timed(() => call("read", {}, ctx(artifact)));
  return { artifact, cold, warm };
}

/** First call after eviction is an apply (keyed, a fresh request id per sample), then a warm apply. */
export async function coldApply(call: Call, ctx: MakeCtx, artifact: string, k: number) {
  const cold = await timed(() => call("apply", { requestId: 1000 + 2 * k, edits: measureEdit(64 + 2 * k) }, ctx(artifact)));
  const warm = await timed(() => call("apply", { requestId: 1001 + 2 * k, edits: measureEdit(65 + 2 * k) }, ctx(artifact)));
  return { artifact, cold, warm };
}

/** findSlots on the M5 team artifact (10 people, 3 rooms, two weeks): the first call (cold), then 5 warm. */
export async function slots(call: Call, ctx: MakeCtx, artifact: string, queries: Record<string, Record<string, unknown>>, warmN = 5) {
  const out: Record<string, { cold: Sample; warm: Sample[]; results?: number; sha256?: string }> = {};
  for (const [name, q] of Object.entries(queries)) {
    const { read, ...input } = q;
    let value: unknown;
    const cold = await timed(async () => {
      const r = await call(String(read), input, ctx(artifact));
      value = r?.ok ? r.value.value : undefined;
      return r;
    });
    const warm: Sample[] = [];
    for (let i = 0; i < warmN; i++) warm.push(await timed(() => call(String(read), input, ctx(artifact))));
    out[name] = { cold, warm, ...(value ? { results: (value as { results?: unknown[] }).results?.length ?? -1, sha256: await sha256(stableJson(value)) } : {}) };
  }
  return out;
}
