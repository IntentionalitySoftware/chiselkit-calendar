// npm run verify:brain step: the MCP protocol without the SDK. Spawns the server binary, writes
// newline-delimited JSON-RPC to its stdin one message at a time and reads newline-delimited JSON-RPC from
// its stdout: initialize, initialized, tools/list, tools/call (create, edit, expand, a refusal), an unknown
// tool, ping, then EOF on stdin, after which the server must exit 0. Every stdout byte must belong to a
// JSON-RPC message. Writes proof/mcp/transcript.txt ("> " sent, "< " received, each the exact line);
// --check fails when a fresh run differs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { at, fail } from "../lib/common.ts";
import { linkBrain } from "../brain/pin.ts";
import { dataDir, serverArgs, serverEnv } from "./lib.ts";

linkBrain();
const check = process.argv.includes("--check");
const OUT = at("proof", "mcp", "transcript.txt");
const data = dataDir();
const child = spawn(process.execPath, serverArgs(data), { env: serverEnv(), stdio: ["pipe", "pipe", "pipe"] });
const transcript: string[] = [];
let buffer = "";
const waiting = new Map<number, (message: any) => void>();
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk: string) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      fail(`stdout carried a line that is not JSON: ${line.slice(0, 200)}`);
    }
    assert.equal(message.jsonrpc, "2.0");
    transcript.push("< " + line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  }
});
let stderr = "";
child.stderr.on("data", (c) => (stderr += c));
const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

function send(message: Record<string, unknown>): Promise<any> {
  const line = JSON.stringify({ jsonrpc: "2.0", ...message });
  transcript.push("> " + line);
  const answer = "id" in message ? new Promise((resolve) => waiting.set(message.id as number, resolve)) : Promise.resolve(undefined);
  child.stdin.write(line + "\n");
  return answer;
}
const call = (id: number, name: string, args: unknown) => send({ id, method: "tools/call", params: { name, arguments: args } });

try {
  const init = await send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw-jsonrpc", version: "1.0.0" } } });
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.equal(init.result.serverInfo.name, "chiselkit-calendar");
  await send({ method: "notifications/initialized" });
  const list = await send({ id: 2, method: "tools/list" });
  assert.ok(list.result.tools.length >= 14);
  const created = await call(3, "create_calendar", { calendar: "raw", zone: "Europe/London", cals: { work: { name: "Work" } } });
  assert.equal(created.result.structuredContent.ok, true);
  const edit = await call(4, "apply_edits", { calendar: "raw", requestId: 1, edits: [{ op: "createEvent", uid: "standup", event: { cal: "work", start: "20270327T013000@Europe/London", dur: "PT15M", title: "Early stand-up", rrule: { freq: "DAILY", count: 3 } } }] });
  assert.equal(edit.result.structuredContent.ok, true);
  const expand = await call(5, "expand", { calendar: "raw", window: { from: "20270327", to: "20270401" } });
  assert.deepEqual(expand.result.structuredContent.value.value.instances.map((i: any) => i.start), ["20270327T013000@Europe/London", "20270329T013000@Europe/London", "20270330T013000@Europe/London"], "01:30 on 2027-03-28 is in the London gap and is skipped (D1)");
  const refused = await call(6, "apply_edits", { calendar: "raw", requestId: 2, edits: [{ op: "deleteEvent", uid: "nope" }] });
  assert.equal(refused.result.isError, true);
  assert.equal(refused.result.structuredContent.code, "UnknownEvent");
  const missing = await call(7, "no_such_tool", {});
  assert.ok(missing.error, "an unknown tool is a JSON-RPC error");
  const ping = await send({ id: 8, method: "ping" });
  assert.deepEqual(ping.result, {});
  child.stdin.end();
  const code = await exited;
  assert.equal(code, 0, `the server exits 0 when stdin closes (stderr: ${stderr})`);
  assert.equal(buffer, "", "no partial message is left on stdout");
} finally {
  child.kill();
  rmSync(data, { recursive: true, force: true });
}

// Without a Brain checkout the server refuses to start, on stderr, before it speaks MCP.
const nobrain = spawn(process.execPath, serverArgs(at(".cache", "mcp-no-brain")), { env: { ...serverEnv(), CHISELKIT_BRAIN_DIR: at(".cache", "no-such-brain") }, stdio: ["pipe", "pipe", "pipe"] });
let out = "";
let err = "";
nobrain.stdout.on("data", (c) => (out += c));
nobrain.stderr.on("data", (c) => (err += c));
const nobrainCode = await new Promise<number | null>((resolve) => nobrain.on("exit", resolve));
assert.equal(nobrainCode, 1);
assert.equal(out, "", "nothing on stdout");
assert.match(err, /no chiselkit-brain checkout at .*set CHISELKIT_BRAIN_DIR/);

const text = transcript.join("\n") + "\n";
if (check) {
  let committed = "";
  try {
    committed = readFileSync(OUT, "utf8");
  } catch {}
  if (committed !== text) fail("proof/mcp/transcript.txt differs from a fresh run; run npm run proof:mcp and review the diff");
  console.log(`mcp transcript: ${transcript.length} raw JSON-RPC lines match proof/mcp/transcript.txt`);
} else {
  mkdirSync(at("proof", "mcp"), { recursive: true });
  writeFileSync(OUT, text);
  console.log(`mcp transcript: ${transcript.length} raw JSON-RPC lines written to proof/mcp/transcript.txt`);
}
