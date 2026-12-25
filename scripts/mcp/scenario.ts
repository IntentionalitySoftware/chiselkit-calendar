// npm run verify:brain step: the MCP server binary in a real stdio session through the official MCP SDK
// client. initialize, tools/list, then a scheduling scenario: create a calendar, import an .ics with a
// recurring series and a Zoom URL, expand a week across the 2027-03-14 spring-forward gap (the 02:30
// instance is skipped, D1), find slots for Chicago, London and Kolkata plus a room, edit and revertTo,
// fork a what-if, page the export, then restart the server on the same data directory and read the same
// state back. Writes proof/mcp/scenario.json; --check fails when a fresh run differs.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { at, fail, stableJson } from "../lib/common.ts";
import { linkBrain } from "../brain/pin.ts";
import { ICS, TEAM_EDITS, dataDir, serverArgs, serverEnv } from "./lib.ts";

linkBrain();
const check = process.argv.includes("--check");
const OUT = at("proof", "mcp", "scenario.json");
const CAL = "acme";
const data = dataDir();
const steps: { step: string; tool?: string; args?: unknown; outcome?: unknown; [key: string]: unknown }[] = [];

type Outcome = { ok: boolean; value?: any; code?: string; details?: any };
async function connect() {
  const transport = new StdioClientTransport({ command: process.execPath, args: serverArgs(data), env: serverEnv(), stderr: "pipe" });
  const client = new Client({ name: "chiselkit-calendar-proof", version: "1.0.0" });
  await client.connect(transport);
  return client;
}
async function callTool(client: Client, name: string, args: Record<string, unknown>, step: string, keep: (o: Outcome) => unknown = (o) => o): Promise<Outcome> {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: Outcome; content: { type: string; text?: string }[] };
  const outcome = r.structuredContent as Outcome;
  assert.ok(outcome, `${name} returned structuredContent`);
  assert.deepEqual(JSON.parse(r.content[0]!.text!), outcome, `${name}: the text block is the same envelope`);
  assert.equal(r.isError === true, outcome.ok === false, `${name}: isError matches the envelope`);
  steps.push({ step, tool: name, args, outcome: keep(outcome) });
  return outcome;
}
const ok = (o: Outcome, what: string) => {
  if (!o.ok) fail(`${what}: ${JSON.stringify(o)}`);
  return o.value;
};
const brief = (instances: any[]) => instances.map((i) => ({ uid: i.uid, start: i.start, end: i.end, source: i.source }));

try {
  let client = await connect();
  const info = client.getServerVersion();
  const tools = (await client.listTools()).tools;
  steps.push({ step: "initialize and tools/list", server: info, tools: tools.map((t) => t.name) });
  for (const name of ["create_calendar", "import_ics", "export_ics", "apply_edits", "expand", "free_busy", "find_slots", "describe", "trace_instance", "verify_integrity", "changes_since", "revert_to", "fork", "head", "is_business_day", "add_business_days", "business_days_between", "next_business_instant", "previous_business_instant", "add_working_time", "working_time_between", "working_spans"])
    assert.ok(tools.some((t) => t.name === name), `tools/list has ${name}`);
  for (const t of tools) assert.equal(t.inputSchema.type, "object");

  const created = ok(await callTool(client, "create_calendar", { calendar: CAL, zone: "America/Chicago", cals: { team: { name: "Team" } } }, "create a calendar"), "create");
  const imported = ok(await callTool(client, "import_ics", { calendar: CAL, requestId: 1, cal: "team", ics: ICS }, "import an .ics: a daily 02:30 series and a weekly Zoom sync", (o) => ({ ok: o.ok, value: { tx: o.value.tx, digest: o.value.digest, counts: o.value.counts, import: o.value.changes.edits.find((c: any) => c.kind === "import") } })), "import");
  assert.equal(imported.changes.edits.filter((c: any) => c.kind === "event").length, 2);
  const sync = imported.changes.edits.find((c: any) => c.uid === "team-sync@acme.example").after;
  assert.equal(sync.loc, "https://zoom.us/j/5550100200", "the Zoom URL is the location");

  const refused = await callTool(client, "import_ics", { calendar: CAL, requestId: 2, cal: "nope", ics: ICS }, "a refusal is an MCP tool error carrying the code");
  assert.equal(refused.code, "UnknownCalendar");
  const invalid = await callTool(client, "expand", { calendar: CAL, window: { from: "2027-03-11", to: "20270318" } }, "a schema refusal carries the kit's code and the issue path");
  assert.equal(invalid.code, "InvalidQuery");

  const team = ok(await callTool(client, "apply_edits", { calendar: CAL, requestId: 3, edits: TEAM_EDITS }, "working hours in Chicago, London and Kolkata, a room and a room booking", (o) => ({ ok: o.ok, value: { tx: o.value.tx, digest: o.value.digest, counts: o.value.counts } })), "team");
  const retry = ok(await callTool(client, "apply_edits", { calendar: CAL, requestId: 3, edits: TEAM_EDITS }, "a retry with the same requestId returns the first receipt", (o) => ({ ok: o.ok, value: { tx: o.value.tx, digest: o.value.digest } })), "retry");
  assert.equal(retry.tx, team.tx);

  const week = ok(await callTool(client, "expand", { calendar: CAL, window: { from: "20270311", to: "20270318" } }, "expand the week of the 2027-03-14 spring-forward gap", (o) => ({ ok: o.ok, value: { tx: o.value.tx, count: o.value.value.count, instances: brief(o.value.value.instances) } })), "expand");
  const watch = week.value.instances.filter((i: any) => i.uid === "deploy-watch@acme.example").map((i: any) => i.start);
  assert.deepEqual(watch, ["20270311T023000@America/Chicago", "20270312T023000@America/Chicago", "20270313T023000@America/Chicago", "20270315T023000@America/Chicago", "20270316T023000@America/Chicago", "20270317T023000@America/Chicago"], "02:30 on 2027-03-14 does not exist and is skipped (D1)");
  const gap = ok(await callTool(client, "trace_instance", { calendar: CAL, query: { uid: "deploy-watch@acme.example", recurrenceId: "20270314T023000@America/Chicago" } }, "trace the skipped instance"), "trace");
  assert.equal(gap.exists, false);
  assert.equal(gap.reason, "nonexistentLocalTime");
  const seventh = week.value.instances.length;
  assert.ok(seventh > 0);

  const slotQuery = { calendar: CAL, window: { from: "20270315", to: "20270317" }, duration: "PT45M", required: ["mailto:sam@acme.example", "mailto:oliver@acme.example", "mailto:priya@acme.example"], resources: ["room-hudson"], maxResults: 4 };
  const slots = ok(await callTool(client, "find_slots", slotQuery, "find 45 minutes for Chicago, London and Kolkata plus the Hudson room", (o) => ({ ok: o.ok, value: { tx: o.value.tx, zone: o.value.value.zone, count: o.value.value.count, results: o.value.value.results.map((r: any) => ({ rank: r.rank, start: r.start, end: r.end, local: r.local, resources: r.resources })), searched: o.value.value.searched } })), "slots");
  const firsts = slots.value.results.map((r: any) => r.local.start);
  assert.equal(firsts[0], "20270315T100000@America/Chicago", "Monday 09:00 is taken by the room booking, so the first slot is 10:00 Chicago (15:00 London, 20:30 Kolkata)");
  for (const r of slots.value.results) assert.ok(r.start >= "20270315T140000Z" && r.end <= "20270316T170000Z");
  assert.ok(!firsts.includes("20270316T090000@America/Chicago"), "Tuesday 09:00 is the team sync");

  const fb = ok(await callTool(client, "free_busy", { calendar: CAL, who: ["mailto:priya@acme.example", "room-hudson"], window: { from: "20270315", to: "20270316" } }, "free/busy for Priya and the room on Monday"), "freeBusy");
  assert.equal(fb.value.busy.length, 2);

  const oliverDays = { owner: "mailto:oliver@acme.example", holidayCals: ["holidays"] };
  const closed = ok(await callTool(client, "is_business_day", { calendar: CAL, work: oliverDays, date: "20270319" }, "is Friday 19 March a business day for Oliver (his stored hours, the stored closures)?"), "isBusinessDay");
  assert.equal(closed.value.businessDay, false);
  assert.equal(closed.value.reason, "holiday");
  const nextDay = ok(await callTool(client, "add_business_days", { calendar: CAL, work: oliverDays, date: "20270318", days: 1 }, "one business day after Thursday 18 March for Oliver"), "addBusinessDays");
  assert.equal(nextDay.value.date, "20270322", "Friday is closed and the weekend is outside his hours");
  const priyaNext = ok(await callTool(client, "next_business_instant", { calendar: CAL, work: { owner: "mailto:priya@acme.example" }, instant: "20270315T120000Z", viewZone: "America/Chicago" }, "Priya's next working instant after 12:00Z, viewed in Chicago"), "nextBusinessInstant");
  assert.deepEqual(priyaNext.value, { local: "20270315T193000@Asia/Kolkata", utc: "20270315T140000Z", view: "20270315T090000@America/Chicago" });
  const due = ok(await callTool(client, "add_working_time", { work: { zone: "America/Chicago", holidays: ["20270315"] }, instant: "20270312T150000@America/Chicago", duration: "PT16H" }, "stateless: 16 working hours from Friday 15:00 Chicago, across the DST change and a Monday holiday"), "addWorkingTime");
  assert.deepEqual(due, { local: "20270317T150000@America/Chicago", utc: "20270317T200000Z" });
  const hours = ok(await callTool(client, "working_time_between", { work: { zone: "Europe/London" }, from: "20270326T120000@Europe/London", to: "20270329T120000@Europe/London" }, "stateless: working time from Friday noon to Monday noon in London, across its DST change"), "workingTimeBetween");
  assert.equal(hours.seconds, 8 * 3600);
  const needsState = await callTool(client, "add_business_days", { work: { owner: "mailto:oliver@acme.example" }, date: "20270318", days: 1 }, "owner without a stored calendar is refused");
  assert.equal(needsState.code, "InvalidQuery");
  assert.equal(needsState.details.reason, "needsState");

  const before = team.tx;
  const moved = ok(await callTool(client, "apply_edits", { calendar: CAL, requestId: 4, baseTx: before, edits: [{ op: "moveInstance", uid: "team-sync@acme.example", recurrenceId: "20270316T090000@America/Chicago", start: "20270316T110000@America/Chicago" }] }, "move Tuesday's team sync to 11:00", (o) => ({ ok: o.ok, value: { tx: o.value.tx, digest: o.value.digest, changes: o.value.changes, previous: o.value.previous } })), "move");
  const conflict = await callTool(client, "apply_edits", { calendar: CAL, requestId: 5, baseTx: before, edits: [{ op: "cancelInstance", uid: "team-sync@acme.example", recurrenceId: "20270323T090000@America/Chicago" }] }, "a stale baseTx is refused with Conflict");
  assert.equal(conflict.code, "Conflict");
  const tuesday = { calendar: CAL, window: { from: "20270316", to: "20270317" }, uids: ["team-sync@acme.example"] };
  const afterMove = ok(await callTool(client, "expand", tuesday, "Tuesday after the move", (o) => ({ ok: o.ok, value: { tx: o.value.tx, instances: brief(o.value.value.instances) } })), "expand moved");
  assert.equal(afterMove.value.instances[0].start, "20270316T110000@America/Chicago");
  const reverted = ok(await callTool(client, "revert_to", { calendar: CAL, requestId: 6, tx: before }, "revertTo the tx before the move", (o) => ({ ok: o.ok, value: { tx: o.value.tx, digest: o.value.digest, changes: o.value.changes } })), "revert");
  assert.equal(reverted.digest, team.digest, "the reverted state is the state at that tx");
  const afterRevert = ok(await callTool(client, "expand", tuesday, "Tuesday after revertTo", (o) => ({ ok: o.ok, value: { tx: o.value.tx, instances: brief(o.value.value.instances) } })), "expand reverted");
  assert.equal(afterRevert.value.instances[0].start, "20270316T090000@America/Chicago");
  const since = ok(await callTool(client, "changes_since", { calendar: CAL, tx: before }, "changes since the tx before the move", (o) => ({ ok: o.ok, value: { tx: o.value.tx, changes: o.value.changes.map((c: any) => ({ tx: c.tx, edits: c.edits.map((e: any) => ({ kind: e.kind, uid: e.uid, change: e.change, window: e.window })) })) } })), "changesSince");
  assert.equal(since.changes.length, 2);

  const forked = ok(await callTool(client, "fork", { calendar: CAL, requestId: 7, target: "acme-what-if" }, "fork a what-if"), "fork");
  ok(await callTool(client, "apply_edits", { calendar: "acme-what-if", requestId: 1, edits: [{ op: "deleteEvent", uid: "hudson-av-check@acme.example" }] }, "free the room in the what-if", (o) => ({ ok: o.ok, value: { tx: o.value.tx, counts: o.value.counts } })), "what-if edit");
  const whatIf = ok(await callTool(client, "find_slots", { ...slotQuery, calendar: "acme-what-if", maxResults: 1 }, "the what-if's first slot", (o) => ({ ok: o.ok, value: { tx: o.value.tx, results: o.value.value.results.map((r: any) => r.local) } })), "what-if slots");
  assert.equal(whatIf.value.results[0].local.start, "20270315T090000@America/Chicago", "with the room free, Monday 09:00 Chicago opens");
  assert.ok(forked.sourceTx);

  const pages: string[] = [];
  let after: string | undefined;
  let exportTx: string | undefined;
  for (;;) {
    const page = ok(await callTool(client, "export_ics", { calendar: CAL, maxBytes: 4096, ...(exportTx ? { at: exportTx } : {}), ...(after ? { after } : {}) }, `export .ics page ${pages.length + 1}`, (o) => ({ ok: o.ok, value: { tx: o.value.tx, bytes: o.value.value.bytes, events: o.value.value.events, next: o.value.value.next } })), "export");
    pages.push(page.value.ics);
    exportTx = page.tx;
    if (page.value.next === null) break;
    after = page.value.next;
  }
  const ics = pages.join("");
  assert.ok(ics.includes("LOCATION:https://zoom.us/j/5550100200") && ics.includes("URL:https://zoom.us/j/5550100200"), "the Zoom URL round-trips");
  steps.push({ step: "the exported team sync", vevent: ics.split("BEGIN:VEVENT").find((v) => v.includes("UID:team-sync@acme.example"))!.split("END:VEVENT")[0]!.split("\r\n").filter(Boolean) });

  const integrity = ok(await callTool(client, "verify_integrity", { calendar: CAL }, "verifyIntegrity"), "verify");
  assert.equal(integrity.valid, true);
  ok(await callTool(client, "describe", { calendar: CAL, budget: 4000 }, "describe"), "describe");
  const head = ok(await callTool(client, "head", { calendar: CAL }, "head before the restart"), "head");
  const final = ok(await callTool(client, "expand", { calendar: CAL, window: { from: "20270311", to: "20270318" } }, "the week before the restart", (o) => ({ ok: o.ok, value: { tx: o.value.tx, count: o.value.value.count } })), "expand final");
  await client.close();

  client = await connect();
  const head2 = ok(await callTool(client, "head", { calendar: CAL }, "head after restarting the server on the same data directory"), "head 2");
  assert.deepEqual(head2, head, "the calendar persisted across a restart");
  const final2 = ok(await callTool(client, "expand", { calendar: CAL, window: { from: "20270311", to: "20270318" } }, "the week after the restart", (o) => ({ ok: o.ok, value: { tx: o.value.tx, count: o.value.value.count } })), "expand 2");
  assert.equal(final2.value.count, final.value.count);
  const undo = ok(await callTool(client, "revert_to", { calendar: CAL, requestId: 8, tx: created.tx }, "undo across the restart: revertTo the empty calendar", (o) => ({ ok: o.ok, value: { tx: o.value.tx, counts: o.value.counts } })), "revert 2");
  assert.ok(Number(undo.tx) > Number(head2.tx));
  const empty = ok(await callTool(client, "describe", { calendar: CAL, budget: 4000 }, "describe the reverted calendar", (o) => ({ ok: o.ok, value: { counts: o.value.counts } })), "describe 2");
  assert.equal(empty.counts.events, 0);
  await client.close();
} finally {
  rmSync(data, { recursive: true, force: true });
}

const text = stableJson({ about: "scripts/mcp/scenario.ts: the MCP server over stdio through @modelcontextprotocol/client (synthetic data, fixed Brain clock and seed)", steps });
if (check) {
  let committed = "";
  try {
    committed = readFileSync(OUT, "utf8");
  } catch {}
  if (committed !== text) fail("proof/mcp/scenario.json differs from a fresh run; run npm run proof:mcp and review the diff");
  console.log(`mcp scenario: ${steps.length} steps over stdio match proof/mcp/scenario.json`);
} else {
  mkdirSync(at("proof", "mcp"), { recursive: true });
  writeFileSync(OUT, text);
  console.log(`mcp scenario: ${steps.length} steps written to proof/mcp/scenario.json`);
}
