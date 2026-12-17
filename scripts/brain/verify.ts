// npm run verify:brain: the Brain proofs, run locally (and in CI once it has a Brain checkout). Needs only a
// checkout of chiselkit-brain at the pinned SHA, found through CHISELKIT_BRAIN_DIR or ../.pins/chiselkit-brain-34a48eb.
import { execFileSync } from "node:child_process";
import { at } from "../lib/common.ts";
import { BRAIN_SHA, brainDir, linkBrain } from "./pin.ts";

linkBrain();
const steps: [string, string[]][] = [
  ["Brain pin, vendored types and shim", [at("scripts", "brain-pin.ts")]],
  ["typecheck against the real Brain package", [at("node_modules", "typescript", "bin", "tsc"), "-p", at("tsconfig.brain.json")]],
  ["parity and durability proofs (standalone, Node SQLite, private workerd)", [at("scripts", "brain", "proofs.ts"), "--check"]],
];
for (const [name, args] of steps) {
  console.log(`\n== ${name}`);
  execFileSync(process.execPath, args, { cwd: at(), stdio: "inherit" });
}
console.log(`\nverify:brain: all checks passed against Brain ${BRAIN_SHA} at ${brainDir()}`);
