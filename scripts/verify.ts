import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { at } from "./lib/common.ts";

const node = (script: string, ...args: string[]): [string, string, string[]] => [script, process.execPath, [at(script), ...args]];
const steps: [string, string, string[]][] = [
  node("scripts/licences.ts"),
  ["typecheck", process.execPath, [at("node_modules", "typescript", "bin", "tsc"), "-p", at("tsconfig.json")]],
  ["typecheck src (no host types)", process.execPath, [at("node_modules", "typescript", "bin", "tsc"), "-p", at("tsconfig.src.json")]],
  node("scripts/contract.ts", "--check"),
  node("scripts/tzdb.ts", "--check"),
  node("scripts/oracle.ts", "--check"),
  node("test/size/measure.ts", "--check"),
  node("scripts/ics-measure.ts", "--check"),
  node("scripts/ics-oracle.ts", "--check"),
  node("scripts/business-oracle.ts", "--check"),
  ["unit tests", process.execPath, ["--test", "test/**/*.test.ts"]],
  node("scripts/slots-hosts.ts", "--check"),
  node("scripts/release-check.ts", "--self-test"),
  node("scripts/consumer.ts", "--check"),
];
if (existsSync(at("node_modules", "@chiselkit", "brain", "package.json"))) steps.push(node("scripts/brain-pin.ts"));
else console.log("verify: Brain pin not installed (expected in CI); vendored types are checked by their SHA-256 instead");

for (const [name, command, args] of steps) {
  console.log(`\n== ${name}`);
  execFileSync(command, args, { cwd: at(), stdio: "inherit" });
}
console.log("\nverify: all checks passed");
