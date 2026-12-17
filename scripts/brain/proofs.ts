// Brain proofs for the calendar binding (npm run verify:brain). Runs the realistic edit script on the
// standalone kit, Node SQLite and private workerd with Brain's own assertEditParity, then the durability
// scenario on both hosts: restart/replay, snapshot fallback, retry receipts and RequestMismatch, baseTx
// Conflict, changesSince and ChangesUnavailable, revertTo, a fork what-if and destroy. Writes proof/brain/
// parity.json and durability.json; --check fails when a fresh run differs from the committed files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { CallerContext } from "@chiselkit/brain";
import { readCalendarAcross, readCalendarAt } from "../../src/brain.ts";
import { ENGINE, calendarKit, canonicalJson, emptyState, readCalendar, type Change, type Edit, type State } from "../../src/index.ts";
import { at, stableJson } from "../lib/common.ts";
import { NOW, SEED, artifactHost, context, nodeHost, type Host } from "./hosts.ts";
import { BRAIN_SHA, linkBrain } from "./pin.ts";
import { STEPS } from "./script.ts";

const check = process.argv.includes("--check");
const brain = linkBrain();
const { assertEditParity } = (await import(pathToFileURL(join(brain, "tests", "conformance.ts")).href)) as {
  assertEditParity: (...args: unknown[]) => Promise<any>;
};

const ARTIFACT = "team-calendar";
const inputs = { clockMs: NOW, seed: SEED, timeZone: "UTC" };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const C = "America/Chicago";
const WEEK = { read: "expand", window: { from: `20270118T000000@${C}`, to: `20270125T000000@${C}` } } as const;
const BUSY = { read: "freeBusy", who: ["mailto:alex@acme.example", "room-a", "room-b"], window: { from: `20270101T000000@${C}`, to: `20270501T000000@${C}` } } as const;
const ICS = { read: "exportIcs", maxBytes: 8192, clockMs: NOW } as const;
/** A week's slot search: Alex required, Jo and Sam optional, a room from a pool, buffers, bounds and a preferred afternoon. */
const FIND = {
  read: "findSlots",
  window: { from: `20270405T000000@${C}`, to: `20270410T000000@${C}` },
  duration: "PT1H",
  required: ["mailto:alex@acme.example"],
  optional: ["mailto:jo@acme.example", "mailto:sam@acme.example"],
  resources: [{ anyOf: ["room-b", "room-a"] }],
  bufferAfter: "PT10M",
  earliest: "0800",
  latest: "1800",
  preferred: [{ from: "1300", to: "1700" }],
  maxResults: 5,
} as const;
/** The fork what-if query: an hour with Alex in Room B on the double-booked day. */
const FORK_FIND = { read: "findSlots", window: { from: `20270407T080000@${C}`, to: `20270407T180000@${C}` }, duration: "PT1H", required: ["mailto:alex@acme.example"], resources: ["room-b"], step: "PT30M", maxResults: 20 } as const;
const outcome = (r: any) => (r.ok ? { ok: true, value: r.value } : { ok: false, code: r.code, details: r.details ?? null });
const hostedOutcome = (r: any) => (r.ok ? { ok: true, value: r.value.value } : { ok: false, code: r.code, details: r.details ?? null });
const starts = (v: any) => v.results.map((x: any) => x.local.start);

function unwrap(r: any): any {
  if (!r.ok) assert.fail(`${r.code}: ${r.message ?? ""}`);
  return r.value;
}

/** Domain observations: the state digest and what a UI or agent reads. */
function observe(state: State) {
  const page = unwrap(readCalendar(state, ICS)) as { ics: string; next: string | null };
  return {
    state: sha(canonicalJson(state)),
    describe: unwrap(calendarKit.describe(state, 4000)),
    verify: calendarKit.verifyIntegrity(state),
    week: unwrap(readCalendar(state, WEEK)),
    busy: unwrap(readCalendar(state, BUSY)),
    slots: outcome(readCalendar(state, FIND)),
    ics: { sha256: sha(page.ics), next: page.next },
  };
}

/** The same observations through Brain: read, describe and verifyIntegrity RPCs and the kit-owned read entrypoint. */
async function hostedObserve(host: Host, ctx?: CallerContext) {
  const read = await host.call("read", {}, ctx);
  const via = (query: object) => readCalendarAt(clientOf(host, ctx), ctx ?? context(ARTIFACT), query as never).then((r) => unwrap(r).value);
  const page = (await via(ICS)) as { ics: string; next: string | null };
  return {
    state: sha(canonicalJson(unwrap(read).state)),
    describe: unwrap(await host.call("describe", { budget: 4000 }, ctx)),
    verify: unwrap(await host.call("verifyIntegrity", {}, ctx)),
    week: await via(WEEK),
    busy: await via(BUSY),
    slots: hostedOutcome(await readCalendarAt(clientOf(host, ctx), ctx ?? context(ARTIFACT), FIND as never)),
    ics: { sha256: sha(page.ics), next: page.next },
  };
}

function clientOf(host: Host, ctx?: CallerContext): any {
  return new Proxy({}, { get: (_t, method: string) => (_c: unknown, input: unknown) => host.call(method, input, ctx) });
}

/** A Brain client that sends each call with the context it is given (for reads across artifacts). */
function routed(host: Host): any {
  return new Proxy({}, { get: (_t, method: string) => (c: CallerContext, input: unknown) => host.call(method, input, c) });
}

type Request = { requestId: number; edits: Edit[]; diffLimit?: number };
type Recorded = { request: Request; written: any; changes: Change[] };

async function hostedApply(host: Host, request: Request): Promise<any> {
  const written = await host.call("apply", request);
  if (!written.ok) return { recorded: written, written };
  const retained = written.value.changes ? written.value.changes.edits : unwrap(await host.call("changesSince", { tx: String(Number(written.value.tx) - 1) })).changes[0].edits;
  return { recorded: { ok: true, value: { changes: retained, previous: written.value.previous } }, written };
}

const tmp = mkdtempSync(join(tmpdir(), "calendar-brain-proof-"));
const hosts: Host[] = [];
try {
  const wdir = join(tmp, "workerd");
  mkdirSync(wdir);
  const node = nodeHost(join(tmp, "node"), ARTIFACT);
  const workerd = await artifactHost(wdir, ARTIFACT);
  hosts.push(node, workerd);

  // ------------------------------------------------------------------------------------------ parity
  let state = emptyState(C);
  for (const h of hosts) unwrap(await h.call("create", { state: calendarKit.checkpoint(state) }));
  const steps: unknown[] = [];
  const recorded: Recorded[] = [];
  const history: { tx: string; state: State }[] = [];
  let requestId = 0;
  let lastPrevious: Edit[] = [];
  let txBeforeSplit = "";
  for (const step of STEPS) {
    const edits = step.undo ? lastPrevious : step.edits;
    const request: Request = { requestId: ++requestId, edits, ...(step.diffLimit !== undefined ? { diffLimit: step.diffLimit } : {}) };
    const writtens: any[] = [];
    let result: any;
    for (const host of hosts) {
      result = await assertEditParity(calendarKit, state, edits, inputs, observe, {
        read: () => hostedObserve(host),
        apply: async () => {
          const r = await hostedApply(host, request);
          writtens.push(r.written);
          return r.recorded;
        },
      });
    }
    assert.deepEqual(writtens[1], writtens[0], `${step.name}: Node and workerd receipts differ`);
    const w = writtens[0];
    if (result.ok) {
      const applied = calendarKit.apply(state, structuredClone(edits), inputs, step.diffLimit === undefined ? {} : { diffLimit: step.diffLimit });
      assert.ok(applied.ok);
      if (step.name.startsWith("this and following: stand-up")) txBeforeSplit = String(Number(w.value.tx) - 1);
      state = applied.value.state;
      history.push({ tx: w.value.tx, state });
      lastPrevious = applied.value.previous ?? [];
      recorded.push({ request, written: w, changes: applied.value.changes });
    } else recorded.push({ request, written: w, changes: [] });
    const changes: Change[] = result.ok ? result.value.changes : [];
    steps.push({
      step: steps.length + 1,
      name: step.name,
      ops: edits.map((e) => e.op),
      ...(result.ok
        ? {
            ok: true,
            tx: w.value.tx,
            digest: w.value.digest,
            state: sha(canonicalJson(state)),
            changes: changes.map((c) => ("uid" in c ? `${c.kind}:${c.change}:${c.uid} ${c.window ? `[${c.window.from}, ${c.window.to ?? "∞"})` : "window:null"}` : `${c.kind}${"change" in c ? ":" + c.change : ""}:${"id" in c ? c.id : "owner" in c ? c.owner : "cal" in c ? c.cal : `${(c as { from: string }).from}->${(c as { to: string }).to}`}`)),
            counts: w.value.counts,
            domainCounts: w.value.domainCounts,
            ...(w.value.truncated ? { truncated: true, responseChanges: w.value.changes } : {}),
            previous: w.value.previous === null ? null : w.value.previous.length,
          }
        : { ok: false, code: result.code, details: result.details }),
    });
  }
  const finalObservation = observe(state);
  const parity = {
    brain: BRAIN_SHA,
    engine: ENGINE.version,
    method: "Brain tests/conformance.ts assertEditParity per step: standalone calendarKit vs openNodeBrain (SQLite) and vs the hosted Worker (the local workerd test artifact dist/workerd: CalendarObject + the private Calendars entrypoint, called through its Service Binding); observations = state digest, describe(4000), verifyIntegrity, expand of one week and freeBusy over four months through readCalendarAt, and the first exportIcs page. Node and workerd receipts (Written) are also compared with each other.",
    clockMs: NOW,
    seed: SEED,
    steps,
    final: { state: finalObservation.state, conflicts: (finalObservation.verify as any).resourceConflicts.count, valid: (finalObservation.verify as any).valid, weekInstances: (finalObservation.week as any).count },
  };

  // -------------------------------------------------------------------------------------- durability
  async function durability(host: Host, dir: string) {
    const out: Record<string, unknown> = {};
    const ctx = context(ARTIFACT);
    const head = unwrap(await host.call("head"));
    const before = await hostedObserve(host);
    await host.restart();
    assert.deepEqual(unwrap(await host.call("head")), head);
    assert.deepEqual(await hostedObserve(host), before);
    out.restart = { tx: head.tx, digest: head.digest, observationsEqual: true };

    // Reads at past transactions (after the restart, so through snapshots and replay): freeBusy and findSlots
    // through readCalendarAt({ at }) equal the pure reads on the script's state at that tx.
    const past = [];
    for (const h of history) {
      const fb = unwrap(await readCalendarAt(clientOf(host), ctx, { at: h.tx, ...BUSY } as never));
      const slots = await readCalendarAt(clientOf(host), ctx, { at: h.tx, ...FIND } as never);
      assert.equal(fb.tx, h.tx);
      assert.deepEqual(fb.value, unwrap(readCalendar(h.state, BUSY)));
      assert.deepEqual(hostedOutcome(slots), outcome(readCalendar(h.state, FIND)));
      past.push({ tx: h.tx, busy: sha(JSON.stringify(fb.value)), slots: slots.ok ? starts(slots.value.value) : (slots as any).code });
    }
    out.pastReads = { reads: ["freeBusy", "findSlots"], txs: past.length, equalToKitAtTx: true, at: past };

    // Retry receipts: the same request returns the original receipt, also after the restart; a different body is RequestMismatch.
    const retried = [];
    for (const r of recorded) {
      const again = await host.call("apply", r.request);
      assert.deepEqual(again, r.written);
      retried.push(r.request.requestId);
    }
    const mismatch = await host.call("apply", { ...recorded[1]?.request, edits: [{ op: "deleteEvent", uid: "standup@acme.example" }] });
    assert.equal(mismatch.code, "RequestMismatch");
    out.retries = { requests: retried.length, identicalReceipts: true, mismatch: mismatch.code };

    // Optimistic locking.
    const conflict = await host.call("apply", { requestId: 1000, baseTx: "3", edits: [{ op: "deleteEvent", uid: "q1-review@acme.example" }] });
    assert.equal(conflict.code, "Conflict");
    out.conflict = { baseTx: "3", code: conflict.code, details: conflict.details };

    // changesSince(0) returns exactly the retained change arrays of every committed write.
    const since = unwrap(await host.call("changesSince", { tx: "0" }));
    const committed = recorded.filter((r) => r.written.ok);
    assert.equal(since.changes.length, committed.length);
    since.changes.forEach((c: { tx: string; edits: Change[] }, i: number) => {
      assert.equal(c.tx, committed[i]?.written.value.tx);
      assert.deepEqual(c.edits, committed[i]?.changes);
    });
    out.changesSince = { from: "0", tx: since.tx, sets: since.changes.length, items: since.changes.reduce((n: number, c: { edits: unknown[] }) => n + c.edits.length, 0), equalToWrites: true };

    // revertTo(tx) is one new transaction whose state equals read({at: tx}).
    const target = unwrap(await host.call("read", { at: txBeforeSplit }));
    const reverted = unwrap(await host.call("revertTo", { requestId: 1001, tx: txBeforeSplit }));
    const now = unwrap(await host.call("read"));
    assert.deepEqual(now.state, target.state);
    assert.equal(now.digest, target.digest);
    out.revertTo = { target: txBeforeSplit, tx: reverted.tx, digest: reverted.digest, stateEqualsReadAt: true, changes: reverted.counts, domainCounts: reverted.domainCounts };
    // Undo the revert with its own inverse, so the what-if starts from the full script state.
    const undone = unwrap(await host.call("apply", { requestId: 1002, edits: reverted.previous }));
    assert.equal(sha(canonicalJson(unwrap(await host.call("read")).state)), sha(canonicalJson(state)));
    out.undoRevert = { tx: undone.tx, stateEqualsScriptEnd: true };

    // Fork what-if: resolve the Room B double booking in a scratch fork; the source must not move.
    const whatif = context("team-calendar-whatif");
    const sourceHead = unwrap(await host.call("head"));
    const forked = unwrap(await host.call("fork", { requestId: 1003, target: whatif }));
    const reshuffle: Edit[] = [{ op: "moveInstance", uid: "ops-review@acme.example", recurrenceId: `20270407T090000@${C}`, start: `20270407T150000@${C}` }];
    const moved = unwrap(await host.call("apply", { requestId: 1, edits: reshuffle }, whatif));
    assert.deepEqual(unwrap(await host.call("head")), sourceHead);
    const srcVerify = unwrap(await host.call("verifyIntegrity")) as any;
    const forkVerify = unwrap(await host.call("verifyIntegrity", {}, whatif)) as any;
    const roomB = { read: "freeBusy", who: ["room-b"], window: { from: `20270405T000000@${C}`, to: `20270410T000000@${C}` } };
    const srcBusy = unwrap(await readCalendarAt(clientOf(host), ctx, roomB as never)).value as any;
    const forkBusy = unwrap(await readCalendarAt(clientOf(host, whatif), whatif, roomB as never)).value as any;
    assert.ok(forkVerify.resourceConflicts.count < srcVerify.resourceConflicts.count);
    const srcSlots = unwrap(await readCalendarAt(clientOf(host), ctx, FORK_FIND as never)) as any;
    const forkSlots = unwrap(await readCalendarAt(clientOf(host, whatif), whatif, FORK_FIND as never)) as any;
    assert.notDeepEqual(starts(forkSlots.value), starts(srcSlots.value));
    assert.deepEqual(forkSlots.value, unwrap(readCalendar(unwrap(calendarKit.apply(state, reshuffle, inputs)).state, FORK_FIND)));
    out.fork = {
      sourceTx: forked.sourceTx,
      forkTx: moved.tx,
      sourceUnchanged: true,
      reshuffle,
      compare: {
        source: { conflicts: srcVerify.resourceConflicts.count, pairs: srcVerify.resourceConflicts.pairs, roomB: srcBusy.busy[0].intervals },
        fork: { conflicts: forkVerify.resourceConflicts.count, pairs: forkVerify.resourceConflicts.pairs, roomB: forkBusy.busy[0].intervals },
      },
      findSlots: { query: FORK_FIND, source: { tx: srcSlots.tx, starts: starts(srcSlots.value), searched: srcSlots.value.searched }, fork: { tx: forkSlots.tx, starts: starts(forkSlots.value), searched: forkSlots.value.searched } },
    };

    // Busy time from another artifact: Sam's personal calendar joins the team artifact's slot search.
    const personal = context("sam-personal");
    const samState = unwrap(
      calendarKit.apply(
        emptyState(C),
        [
          { op: "addCalendar", id: "me", calendar: { name: "Sam (personal)", owner: "mailto:sam@acme.example" } },
          { op: "createEvent", uid: "dentist@sam.example", event: { cal: "me", start: `20270407T100000@${C}`, dur: "PT90M", title: "Dentist" } },
          { op: "createEvent", uid: "school-run@sam.example", event: { cal: "me", start: `20270407T150000@${C}`, dur: "PT30M", title: "School run", status: "TENTATIVE" } },
        ],
        inputs,
      ),
    ).state;
    unwrap(await host.call("create", { state: calendarKit.checkpoint(samState) }, personal));
    const withSam = { ...FORK_FIND, required: ["mailto:alex@acme.example", "mailto:sam@acme.example"] };
    const alone = unwrap(await readCalendarAt(clientOf(host), ctx, withSam as never)) as any;
    const across = unwrap(await readCalendarAcross(routed(host), ctx, withSam as never, [{ ctx: personal }])) as any;
    assert.ok(starts(across.value).length < starts(alone.value).length);
    out.across = { query: withSam, sources: across.sources, teamOnly: starts(alone.value), withPersonal: starts(across.value) };

    // 1,010 small writes (an agent rewriting the review agenda): snapshots every 64 tx, then ChangesUnavailable (gap).
    const first = Number(unwrap(await host.call("head")).tx);
    for (let i = 0; i < 1010; i++) unwrap(await host.call("apply", { requestId: 2000 + i, edits: [{ op: "updateEvent", uid: "q1-review@acme.example", scope: "series", patch: { desc: `Agenda rev ${i + 1}: /docs/q1-plan.md` } }] }));
    const last = unwrap(await host.call("head"));
    const gap = await host.call("changesSince", { tx: String(first - 1) });
    assert.equal(gap.code, "ChangesUnavailable");
    const recent = unwrap(await host.call("changesSince", { tx: String(Number(last.tx) - 5) }));
    out.changesUnavailable = { since: String(first - 1), head: last.tx, code: gap.code, details: gap.details, recentSets: recent.changes.length };

    // Snapshot fallback: corrupt every stored snapshot while the host is down; reopening replays from the journal.
    const probe = String(Number(last.tx) - 70);
    const atProbe = unwrap(await host.call("read", { at: probe }));
    const atHead = unwrap(await host.call("read"));
    await host.stop();
    const corrupted = corruptSnapshots(dir);
    assert.ok(corrupted > 0, "expected stored snapshots");
    await host.restart();
    assert.deepEqual(unwrap(await host.call("read")), atHead);
    assert.deepEqual(unwrap(await host.call("read", { at: probe }), ), atProbe);
    out.snapshotFallback = { head: atHead.tx, digest: atHead.digest, probe, corruptedSnapshots: corrupted, readsEqual: true };

    // Destroy the what-if fork: Deleted forever, and it cannot be recreated.
    unwrap(await host.call("destroy", {}, whatif));
    const codes = {
      read: (await host.call("read", {}, whatif)).code,
      apply: (await host.call("apply", { requestId: 2, edits: reshuffle }, whatif)).code,
      create: (await host.call("create", { state: emptyState(C) }, whatif)).code,
      destroyAgain: (await host.call("destroy", {}, whatif)).ok,
    };
    assert.equal(codes.read, "Deleted");
    assert.equal(codes.apply, "Deleted");
    assert.equal(codes.create, "Deleted");
    assert.deepEqual(unwrap(await host.call("head")), last);
    out.destroy = { ...codes, sourceUnaffected: true };
    return out;
  }

  const nodeOut = await durability(node, join(tmp, "node"));
  const workerdOut = await durability(workerd, wdir);
  assert.deepEqual(workerdOut, nodeOut, "Node and workerd durability results differ");
  const durabilityProof = { brain: BRAIN_SHA, engine: ENGINE.version, hosts: ["node", "workerd"], hostsAgree: true, clockMs: NOW, seed: SEED, result: nodeOut };

  const files: [string, unknown][] = [
    ["parity.json", parity],
    ["durability.json", durabilityProof],
  ];
  let stale = false;
  for (const [name, value] of files) {
    const path = at("proof", "brain", name);
    const text = stableJson(value);
    if (check) {
      let old = "";
      try {
        old = readFileSync(path, "utf8");
      } catch {}
      if (old !== text) {
        console.error(`proof/brain/${name} differs from a fresh run; run npm run prove:brain`);
        stale = true;
      }
    } else writeFileSync(path, text);
  }
  if (stale) process.exitCode = 1;
  else console.log(`brain proofs: ${STEPS.length} parity steps on standalone, Node and workerd; durability agreed on both hosts (Brain ${BRAIN_SHA.slice(0, 7)})`);
} finally {
  for (const h of hosts) await h.stop().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}

function corruptSnapshots(dir: string): number {
  let n = 0;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".sqlite")) {
        const db = new DatabaseSync(p);
        try {
          if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='snapshots'").get()) continue;
          const rows = db.prepare("SELECT count(*) AS n FROM snapshots").get() as { n: number };
          if (!rows.n) continue;
          db.prepare("UPDATE snapshot_parts SET bytes=?").run(Buffer.from('{"timeZone":"UTC","state":{"v":1}}'));
          db.exec("UPDATE snapshots SET value_digest='corrupted'");
          n += rows.n;
        } finally {
          db.close();
        }
      }
    }
  };
  walk(dir);
  return n;
}
