import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { at, fail } from "./lib/common.ts";

const SHA = "cba904eebae2fdc41a5ef108d3f50fda5c106e6b";
let pin: string;
try {
  pin = realpathSync(at("node_modules", "@chiselkit", "brain"));
} catch {
  fail("node_modules/@chiselkit/brain is missing; clone Brain at the pinned SHA into ../.pins/chiselkit-brain-cba904e and npm install");
}
const head = execFileSync("git", ["-C", pin, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (head !== SHA) fail(`${pin} is at ${head}, expected ${SHA}`);
const dirty = execFileSync("git", ["-C", pin, "status", "--porcelain"], { encoding: "utf8" }).trim();
if (dirty) fail(`${pin} has local changes:\n${dirty}`);
for (const file of ["types.ts", "ports.ts"]) {
  const vendored = readFileSync(at("vendor", "brain-types", file));
  const pinned = readFileSync(join(pin, "src", file));
  if (!vendored.equals(pinned)) fail(`vendor/brain-types/${file} differs from ${pin}/src/${file}`);
}
const common = readFileSync(join(pin, "src", "common.ts"), "utf8");
const { LIMITS } = await import(new URL("../test/brain-limits.ts", import.meta.url).href);
for (const [key, value] of Object.entries(LIMITS as Record<string, number>)) {
  const match = common.match(new RegExp(`${key}: ([\\d_]+),`));
  if (!match || Number((match[1] as string).replaceAll("_", "")) !== value) fail(`test/brain-limits.ts ${key}=${value} does not match ${pin}/src/common.ts`);
}
console.log(`vendor/brain-types matches ${pin} at ${SHA}`);
