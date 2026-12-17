// Free/busy and slot-finding determinism across hosts (part of npm run verify). Runs the seeded scenarios
// (test/slots-gen.ts, vectors/slots/seed.json) through readCalendar in Node and inside a private workerd
// isolate, requires byte-identical JSON from both and from a repeated Node run, and checks the per-case
// SHA-256s against expected/slots-hosts.json (--check; without it the file is rewritten).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { build } from "esbuild";
import { ENGINE, readCalendar } from "../src/index.ts";
import { SLOT_SEED, scenario } from "../test/slots-gen.ts";
import { at, sha256, stableJson } from "./lib/common.ts";

const check = process.argv.includes("--check");
const cases = Array.from({ length: SLOT_SEED.hostCases }, (_, i) => scenario(i));
const queries = cases.flatMap((c) => [
  { name: `${c.name}/findSlots`, state: c.state, query: c.findSlots },
  { name: `${c.name}/freeBusy`, state: c.state, query: c.freeBusy },
]);
const node = queries.map((q) => JSON.stringify(readCalendar(q.state, q.query)));
const again = queries.map((q) => JSON.stringify(readCalendar(q.state, q.query)));
assert.deepEqual(again, node, "a repeated Node run differs");

const dir = mkdtempSync(join(tmpdir(), "calendar-slots-hosts-"));
let workerd: string[];
try {
  await build({
    stdin: {
      resolveDir: at(),
      loader: "js",
      contents: `import { readCalendar } from "./src/index.ts";
export default { async fetch(req) { const qs = await req.json(); return Response.json(qs.map((q) => JSON.stringify(readCalendar(q.state, q.query)))); } };`,
    },
    bundle: true,
    platform: "browser",
    format: "esm",
    outfile: join(dir, "slots.mjs"),
    logLevel: "silent",
  });
  writeFileSync(
    join(dir, "config.capnp"),
    `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  sockets = [(name="http",address="127.0.0.1:0",http=(),service="slots")],
  services = [(name="slots",worker=(compatibilityDate="2026-11-01",modules=[(name="slots.mjs",esModule=embed "slots.mjs")]))]
);`,
  );
  const child = spawn(at("node_modules", ".bin", "workerd"), ["serve", "config.capnp", "--control-fd", "3"], { cwd: dir, stdio: ["ignore", "ignore", "inherit", "pipe"] });
  try {
    const port = await Promise.race([once(child.stdio[3] as Readable, "data").then(([d]) => JSON.parse(String(d)).port as number), once(child, "exit").then(() => 0)]);
    assert.ok(port, "workerd did not start");
    workerd = [];
    for (let i = 0; i < queries.length; i += 40) {
      const batch = queries.slice(i, i + 40).map(({ state, query }) => ({ state, query }));
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify(batch) });
      workerd.push(...((await res.json()) as string[]));
    }
  } finally {
    child.kill();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
for (const [i, q] of queries.entries()) assert.equal(workerd[i], node[i], `${q.name}: workerd and Node differ`);

const digests = Object.fromEntries(queries.map((q, i) => [q.name, sha256(node[i] as string)]));
const out = { engine: ENGINE.version, seed: SLOT_SEED.seed, cases: SLOT_SEED.hostCases, hosts: ["node", "workerd"], identical: true, all: sha256(node.join("\n")), digests };
const path = at("expected", "slots-hosts.json");
const text = stableJson(out);
const okCount = node.filter((s) => s.startsWith('{"ok":true')).length;
if (check) {
  let old = "";
  try {
    old = readFileSync(path, "utf8");
  } catch {}
  if (old !== text) {
    console.error("expected/slots-hosts.json differs from a fresh run; run node scripts/slots-hosts.ts");
    process.exit(1);
  }
} else writeFileSync(path, text);
console.log(`slots hosts: ${queries.length} reads (${okCount} answered) identical in Node (twice) and workerd; digest ${out.all.slice(0, 12)}`);
