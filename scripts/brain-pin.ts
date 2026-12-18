import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { at, fail } from "./lib/common.ts";

import { BRAIN_SHA as SHA, linkBrain } from "./brain/pin.ts";

// Uses CHISELKIT_BRAIN_DIR or ../.pins/chiselkit-brain-baf87dc (scripts/brain/pin.ts), linked as node_modules/@chiselkit/brain.
const pin = linkBrain();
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
  if (!match || Number((match[1] as string).replaceAll("_", "")) !== value) fail(`contract/source.ts BRAIN_LIMITS.${key}=${value} does not match ${pin}/src/common.ts`);
}
// The CI type-checking shim declares jsonBackend and canonical; they must still have these signatures at the pin.
const runtime = readFileSync(join(pin, "src", "runtime.ts"), "utf8");
if (!runtime.includes("export function jsonBackend<S, E extends Json, C extends Json[], P extends Json, I extends Json[] | null>(\n  kit: Kit<S, E, C, P, I>,\n): BackendAdapter {"))
  fail(`vendor/brain-types/brain.d.ts: jsonBackend's signature changed in ${pin}/src/runtime.ts`);
if (!common.includes("export function canonical(value: unknown): string {")) fail(`vendor/brain-types/brain.d.ts: canonical's signature changed in ${pin}/src/common.ts`);
console.log(`vendor/brain-types matches ${pin} at ${SHA}`);
