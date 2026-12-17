// Version identity proof (npm run verify:brain): open calendars written by a simulated older release and
// show that nothing moves without an explicit migrate.
//
// The simulated release is this code built against a tzdb table relabelled 2026e in which
// America/Sao_Paulo still observes daylight time (its pre-2019 rule: from the first Sunday of November to
// the third Sunday of February), the shape of the real tzdb 2019b change. A Monday 09:00 Sao Paulo meeting
// on 2027-01-04 is 11:00Z there and 12:00Z under 2026f.
//
// Scenarios, each on Node SQLite and on the hosted Worker (the workerd test artifact, its calendar.mjs
// swapped between the two builds over the same Durable Object storage), plus the standalone kit:
// A "clean": Brain replays the old journal to the recorded digest, so the artifact opens; every domain
//   read and edit is refused with EngineMismatch (details.migrate) and the raw state still says 2026e;
//   the migrate edit (Worker: the migrate method) is one journaled transaction that names the zones
//   whose instants may move; afterwards the meeting is at 12:00Z; reads at a pre-migrate tx stay refused;
//   rolling the binary back to the older release cannot replay the migrate and refuses with EngineMismatch.
// B "diverged": a this-and-following split computed its UNTIL from a Sao Paulo instant, so replay under
//   2026f cannot reproduce the recorded digest: Brain refuses with EngineMismatch; an editor cannot
//   migrate it; a manager's migrate re-identifies the journal (Brain's migrate option) and then applies
//   the migrate edit. Node (openNodeBrain with migrate: true, then the edit) reaches the same digest.
// Writes proof/brain/engine-upgrade.json; --check fails when a fresh run differs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CallerContext } from "@chiselkit/brain";
import { openNodeBrain } from "@chiselkit/brain/node";
import { build } from "esbuild";
import { readCalendarAt } from "../../src/brain.ts";
import { ENGINE, TZDB_VERSION, calendarKit, readCalendar, type Edit, type State } from "../../src/index.ts";
import { at, stableJson } from "../lib/common.ts";
import { bundle, tzdbOverride } from "../worker-build.ts";
import { NOW, SEED, artifactHost, context, options } from "./hosts.ts";
import { BRAIN_SHA, linkBrain } from "./pin.ts";

linkBrain();
const check = process.argv.includes("--check");
const OLD = "2026e";
const SP = "America/Sao_Paulo";
const CHI = "America/Chicago";

/** The 2026f table relabelled 2026e, with Sao Paulo's pre-2019 daylight-time rule as its footer. */
export function olderTable(): string {
  const table = readFileSync(at("src", "tz", "tzdb.generated.ts"), "utf8");
  const relabelled = table.replace(`export const TZDB_VERSION = "${TZDB_VERSION}";`, `export const TZDB_VERSION = "${OLD}";`);
  const line = relabelled.split("\n").find((l) => l.startsWith(`  "${SP}": `)) as string;
  assert.ok(line.endsWith('|<-03>3",'), "Sao Paulo's 2026f footer changed; update the simulation");
  const out = relabelled.replace(line, line.replace('|<-03>3",', '|<-03>3<-02>,M11.1.0/0,M2.3.0/0",'));
  assert.notEqual(out, table);
  return out;
}

const cache = at(".cache", "engine-upgrade");
mkdirSync(cache, { recursive: true });
const source = olderTable();
await build({
  stdin: { contents: 'export { calendarBackend, readCalendarAt } from "./src/brain.ts"; export { calendarKit, emptyState, readCalendar, ENGINE } from "./src/index.ts";', resolveDir: at(), loader: "ts" },
  bundle: true,
  platform: "node",
  format: "esm",
  external: ["@chiselkit/brain"],
  outfile: join(cache, "older-engine.mjs"),
  logLevel: "warning",
  plugins: [tzdbOverride(source)],
});
const older = (await import(pathToFileURL(join(cache, "older-engine.mjs")).href + "?" + Date.now())) as {
  calendarBackend: typeof options.backend;
  readCalendarAt: typeof readCalendarAt;
  calendarKit: typeof calendarKit;
  emptyState: (zone: string) => State;
  readCalendar: typeof readCalendar;
  ENGINE: typeof ENGINE;
};
const olderWorker = join(cache, "calendar-2026e.mjs");
await bundle(olderWorker, [tzdbOverride(source)]);
assert.equal(older.ENGINE.tzdb, OLD);

const inputs = { clockMs: NOW, seed: SEED, timeZone: "UTC" };
const WEEK = { read: "expand", window: { from: "20270104T000000Z", to: "20270111T000000Z" } } as const;
const JAN18 = { read: "expand", window: { from: "20270111T000000Z", to: "20270125T000000Z" } } as const;
const SETUP: Edit[] = [
  { op: "addCalendar", id: "team", calendar: { name: "Team" } },
  { op: "createEvent", uid: "sp-sync@acme.example", event: { cal: "team", start: `20270104T090000@${SP}`, dur: "PT1H", title: "Sao Paulo sync", rrule: { freq: "WEEKLY", byday: ["MO"] } } },
  { op: "createEvent", uid: "chi-sync@acme.example", event: { cal: "team", start: `20270104T100000@${CHI}`, dur: "PT30M", title: "Chicago sync", rrule: { freq: "WEEKLY", byday: ["MO"] } } },
];
const SPLIT: Edit[] = [{ op: "updateEvent", uid: "sp-sync@acme.example", scope: "thisAndFollowing", recurrenceId: `20270118T090000@${SP}`, patch: { title: "Sao Paulo sync (new agenda)" } }];
const MIGRATE: Edit[] = [{ op: "migrate", tzdb: TZDB_VERSION }];
const times = (v: any) => v.instances.map((i: any) => `${i.uid.replace("@acme.example", "")} ${new Date(i.from * 1000).toISOString().slice(0, 16)}Z`);
const code = (r: any) => (r.ok ? "ok" : r.code);
const brief = (r: any): any => (r.ok ? "ok" : { code: r.code, reason: r.details?.reason ?? null, migrate: r.details?.migrate ?? null, retryable: r.details?.retryable ?? null });

type Api = { call(method: string, input?: unknown, ctx?: CallerContext): Promise<any> };
function proxy(api: Api): any {
  return new Proxy({}, { get: (_t, m: string) => (c: CallerContext, i: unknown) => api.call(m, i, c) });
}
const read = (api: Api, ctx: CallerContext, q: object, atTx?: string) => readCalendarAt(proxy(api), ctx, (atTx ? { ...q, at: atTx } : q) as never);

// ------------------------------------------------------------------------------------------- standalone

const standalone = (() => {
  const s0 = older.calendarKit.apply(older.emptyState(CHI), SETUP, inputs);
  assert.ok(s0.ok);
  const oldState = s0.value.state;
  assert.equal(oldState.tzdb, OLD);
  const before = older.readCalendar(oldState, WEEK) as any;
  const refusedRead = readCalendar(oldState, WEEK);
  const refusedEdit = calendarKit.apply(oldState, [{ op: "deleteEvent", uid: "chi-sync@acme.example" }], inputs);
  const migrated = calendarKit.apply(oldState, MIGRATE, inputs);
  assert.ok(migrated.ok);
  const after = readCalendar(migrated.value.state, WEEK) as any;
  return {
    olderRelease: { week: times(before.value) },
    read: brief(refusedRead),
    edit: brief(refusedEdit),
    migrate: { changes: migrated.value.changes, previous: migrated.value.previous },
    afterMigrate: { week: times(after.value) },
  };
})();
assert.deepEqual(standalone.read, { code: "EngineMismatch", reason: "older", migrate: { op: "migrate", tzdb: TZDB_VERSION }, retryable: null });

// ------------------------------------------------------------------------------------------- hosts

type Switchable = Api & { name: string; useOlder(): Promise<void>; useCurrent(migrate?: boolean): Promise<void>; migrate(ctx: CallerContext, requestId: number): Promise<any>; stop(): Promise<void> };

function nodeSwitchable(dir: string): Switchable {
  let brain: any;
  const open = (backend: unknown, migrate = false) => {
    brain = openNodeBrain({ ...options, backend: backend as never, directory: dir, ...(migrate ? { migrate: true } : {}) });
  };
  open(older.calendarBackend);
  return {
    name: "node",
    call: (m, i = {}, c) => brain[m](c, i),
    async useOlder() {
      await brain.close();
      open(older.calendarBackend);
    },
    async useCurrent(migrate = false) {
      await brain.close();
      open(options.backend, migrate);
    },
    migrate: (c, requestId) => brain.apply(c, { requestId, edits: MIGRATE }),
    stop: () => brain.close(),
  };
}

async function workerSwitchable(dir: string): Promise<Switchable> {
  const host = await artifactHost(dir, "unused", olderWorker);
  return {
    name: "workerd",
    call: (m, i = {}, c) => host.call(m, i, c),
    useOlder: () => host.use(olderWorker),
    useCurrent: () => host.use(at("dist", "workerd", "calendar.mjs")),
    async migrate(c, requestId) {
      const r = await host.call("migrate", { requestId }, c);
      return r.ok ? { ok: true, value: r.value.written } : r;
    },
    stop: () => host.stop(),
  };
}

async function scenarios(h: Switchable) {
  const A = context("clean-calendar");
  const B = context("diverged-calendar");
  const managerB = context("diverged-calendar", "manager");
  const out: Record<string, any> = {};
  // Written by the older release.
  for (const [ctx, edits] of [
    [A, SETUP],
    [B, [...SETUP, ...SPLIT]],
  ] as const) {
    assert.ok((await h.call("create", { state: older.emptyState(CHI) }, ctx)).ok);
    let id = 0;
    for (const e of edits) assert.ok((await h.call("apply", { requestId: ++id, edits: [e] }, ctx)).ok, h.name);
  }
  const oldHeadA = (await h.call("head", {}, A)).value;
  const oldHeadB = (await h.call("head", {}, B)).value;
  const oldWeek = await older.readCalendarAt(proxy(h), A, WEEK as never);
  assert.ok(oldWeek.ok);
  out.olderRelease = { engine: oldHeadA.engine, headA: oldHeadA, headB: { tx: oldHeadB.tx, digest: oldHeadB.digest }, week: times(oldWeek.value.value) };

  // A: the current release opens the clean journal and refuses to evaluate it until migrated.
  await h.useCurrent();
  const headA = await h.call("head", {}, A);
  assert.equal(headA.value.digest, oldHeadA.digest);
  const raw = await h.call("read", {}, A);
  const refused = {
    expand: brief(await read(h, A, WEEK)),
    findSlots: brief(await read(h, A, { read: "findSlots", window: WEEK.window, duration: "PT30M", required: ["mailto:x@acme.example"] })),
    describe: brief(await h.call("describe", { budget: 2000 }, A)),
    verifyIntegrity: brief(await h.call("verifyIntegrity", {}, A)),
    apply: brief(await h.call("apply", { requestId: 100, edits: [{ op: "deleteEvent", uid: "chi-sync@acme.example" }] }, A)),
  };
  for (const r of Object.values(refused)) assert.deepEqual(r, { code: "EngineMismatch", reason: "older", migrate: { op: "migrate", tzdb: TZDB_VERSION }, retryable: null });
  assert.deepEqual((await h.call("head", {}, A)).value, headA.value, "a refused edit must not write");
  const migrated = await h.migrate(A, 101);
  assert.ok(migrated.ok, JSON.stringify(migrated));
  const after = await read(h, A, WEEK);
  assert.ok(after.ok);
  const atOld = await read(h, A, WEEK, oldHeadA.tx);
  await h.useCurrent();
  const restarted = await h.call("head", {}, A);
  assert.deepEqual(restarted.value, (await h.call("head", {}, A)).value);
  out.clean = {
    opens: { tx: headA.value.tx, digestUnchanged: true, engine: headA.value.engine, rawStateTzdb: raw.value.state.tzdb },
    refusedUntilMigrated: refused,
    migrate: { tx: migrated.value.tx, digest: migrated.value.digest, changes: migrated.value.changes, previous: migrated.value.previous },
    afterMigrate: { week: times(after.value.value) },
    readAtPreMigrateTx: brief(atOld),
    restartedHead: restarted.value,
  };
  // Rolling back to the older release: it cannot replay the migrate edit.
  await h.useOlder();
  const rolledBack = { head: brief(await h.call("head", {}, A)), read: brief(await h.call("read", {}, A)) };
  assert.equal(rolledBack.read.code, "EngineMismatch");
  out.clean.rollbackToOlderRelease = rolledBack;

  // B: replay of the split diverges under 2026f.
  await h.useCurrent();
  const diverged = { head: brief(await h.call("head", {}, B)), read: brief(await h.call("read", {}, B)) };
  assert.equal(diverged.read.code, "EngineMismatch");
  let editorMigrate: unknown = null;
  let migratedB: any;
  if (h.name === "workerd") {
    editorMigrate = brief(await h.call("migrate", { requestId: 200 }, B));
    migratedB = await h.call("migrate", { requestId: 200 }, managerB);
    assert.ok(migratedB.ok, JSON.stringify(migratedB));
    migratedB = { journal: migratedB.value.journal, migrated: migratedB.value.migrated, tx: migratedB.value.tx, digest: migratedB.value.digest, changes: migratedB.value.written.changes };
  } else {
    await h.useCurrent(true);
    const w = await h.migrate(managerB, 200);
    assert.ok(w.ok, JSON.stringify(w));
    migratedB = { journal: "reidentified", migrated: { from: OLD, to: TZDB_VERSION }, tx: w.value.tx, digest: w.value.digest, changes: w.value.changes };
    await h.useCurrent();
  }
  const afterB = await read(h, B, JAN18);
  assert.ok(afterB.ok);
  out.diverged = { refused: diverged, editorMigrate, migrate: migratedB, afterMigrate: { fromJan11: times(afterB.value.value) } };
  return out;
}

const tmp = mkdtempSync(join(tmpdir(), "calendar-engine-upgrade-"));
const running: Switchable[] = [];
try {
  const node = nodeSwitchable(join(tmp, "node"));
  running.push(node);
  mkdirSync(join(tmp, "w"));
  const worker = await workerSwitchable(join(tmp, "w"));
  running.push(worker);
  const nodeOut = await scenarios(node);
  const workerOut = await scenarios(worker);
  const { editorMigrate, ...workerDiverged } = workerOut.diverged;
  const { editorMigrate: _none, ...nodeDiverged } = nodeOut.diverged;
  assert.deepEqual({ ...workerOut, diverged: workerDiverged }, { ...nodeOut, diverged: nodeDiverged }, "Node and the Worker disagree");
  assert.deepEqual(editorMigrate, { code: "RoleForbidden", reason: "migrate", migrate: null, retryable: null });
  assert.deepEqual(nodeOut.olderRelease.week, ["sp-sync 2027-01-04T11:00Z", "chi-sync 2027-01-04T16:00Z"]);
  assert.deepEqual(nodeOut.clean.afterMigrate.week, ["sp-sync 2027-01-04T12:00Z", "chi-sync 2027-01-04T16:00Z"]);
  const proof = {
    brain: BRAIN_SHA,
    engine: ENGINE.version,
    olderEngine: older.ENGINE.version,
    simulation: `tzdb ${TZDB_VERSION} relabelled ${OLD}, with ${SP}'s footer <-03>3 replaced by its pre-2019 rule <-03>3<-02>,M11.1.0/0,M2.3.0/0`,
    clockMs: NOW,
    hostsAgree: true,
    standalone,
    hosts: { ...nodeOut, diverged: { ...nodeOut.diverged, workerEditorMigrate: editorMigrate } },
  };
  const path = at("proof", "brain", "engine-upgrade.json");
  const text = stableJson(proof);
  if (check) {
    let old = "";
    try {
      old = readFileSync(path, "utf8");
    } catch {}
    if (old !== text) {
      console.error("proof/brain/engine-upgrade.json differs from a fresh run; run node scripts/brain/engine-upgrade.ts");
      process.exitCode = 1;
    }
  } else writeFileSync(path, text);
  if (!process.exitCode) console.log(`engine upgrade: ${older.ENGINE.version} -> ${ENGINE.version} refused until migrated on the kit, Node and the Worker; diverged journal re-identified only by a manager`);
} finally {
  for (const h of running) await h.stop().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}
void code;
