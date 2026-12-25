// npm run verify:brain: the Brain proofs, run locally (and in CI once it has a Brain checkout). Needs only a
// checkout of chiselkit-brain at the pinned SHA, found through CHISELKIT_BRAIN_DIR or ../.pins/chiselkit-brain-baf87dc.
import { execFileSync } from "node:child_process";
import { at } from "../lib/common.ts";
import { BRAIN_SHA, brainDir, linkBrain } from "./pin.ts";

linkBrain();
const steps: [string, string[]][] = [
  ["Brain pin, vendored types and shim", [at("scripts", "brain-pin.ts")]],
  ["typecheck against the real Brain package", [at("node_modules", "typescript", "bin", "tsc"), "-p", at("tsconfig.brain.json")]],
  ["typecheck the hosted Worker (Workers types, implements the generated contract)", [at("node_modules", "typescript", "bin", "tsc"), "-p", at("tsconfig.worker.json")]],
  ["build the hosted Worker and the local workerd test artifact", [at("scripts", "worker-build.ts")]],
  ["deploy release check (config, bundle, RPC surface from the prototype chains, runtime in workerd)", [at("scripts", "release-check.ts")]],
  ["RPC surface regression: names outside the contract refused on the binding and on object stubs", [at("scripts", "brain", "rpc-surface.ts"), "--check"]],
  ["RPC allow-list test (after Brain's tests/surface.test.ts): Calendars and CalendarObject expose exactly their lists", ["--test", at("scripts", "brain", "surface.test.ts")]],
  ["parity and durability proofs (standalone, Node SQLite, the hosted Worker)", [at("scripts", "brain", "proofs.ts"), "--check"]],
  ["the hosted Worker's reads, contract schemas, tenancy and limits", [at("scripts", "brain", "worker-proof.ts"), "--check"]],
  ["engine upgrade from a simulated older tzdb (kit, Node SQLite, the hosted Worker)", [at("scripts", "brain", "engine-upgrade.ts"), "--check"]],
  ["the standalone consumer's results reproduced by Node SQLite and the hosted Worker", [at("scripts", "brain", "consumer-hosted.ts"), "--check"]],
  ["typecheck the MCP server (mcp/) against the real Brain package and the MCP SDK", [at("node_modules", "typescript", "bin", "tsc"), "-p", at("tsconfig.mcp.json")]],
  ["MCP server over stdio with the SDK client: a scheduling scenario, revertTo, fork and a restart", [at("scripts", "mcp", "scenario.ts"), "--check"]],
  ["MCP server over stdio as raw newline-delimited JSON-RPC, and a clear refusal without Brain", [at("scripts", "mcp", "transcript.ts"), "--check"]],
];
for (const [name, args] of steps) {
  console.log(`\n== ${name}`);
  execFileSync(process.execPath, args, { cwd: at(), stdio: "inherit" });
}
console.log(`\nverify:brain: all checks passed against Brain ${BRAIN_SHA} at ${brainDir()}`);
