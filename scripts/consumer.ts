// Standalone consumer proof (part of npm run verify; no Brain needed). Packs @chiselkit/calendar exactly as
// npm would publish it, installs only that tarball and zod into an empty folder outside the repository,
// type-checks the consumer strictly against the shipped declarations (no ambient types), runs the shared
// consumer script (scripts/lib/consumer-script.ts) with no Brain, and writes proof/consumer/standalone.json.
// scripts/brain/consumer-hosted.ts (npm run verify:brain) runs the same script on Node SQLite and the
// hosted Worker and requires identical results. --check fails when a fresh run differs from the file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { at, sha256, stableJson } from "./lib/common.ts";
import { CONSUMER_SCRIPT } from "./lib/consumer-script.ts";
import { buildPackage } from "./build-pkg.ts";

const check = process.argv.includes("--check");
const ALLOWED_FILES = /^(README\.md|LICENSE-MIT|LICENSE-APACHE|RELEASES\.md|package\.json|contract\/contract\.(ts|json)|dist\/pkg\/.+\.(js|d\.ts))$/;

buildPackage();
const scratch = mkdtempSync(join(tmpdir(), "calendar-consumer-"));
try {
  const env = { ...process.env, NODE_PATH: "", NODE_OPTIONS: "", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };
  const npm = (args: string[], cwd: string) => execFileSync("npm", args, { cwd, env, encoding: "utf8" });
  const [packed] = JSON.parse(npm(["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", scratch], at())) as { filename: string; files: { path: string }[]; size: number; unpackedSize: number }[];
  assert.ok(packed);
  const files = packed.files.map((f) => f.path).sort();
  const unexpected = files.filter((f) => !ALLOWED_FILES.test(f));
  assert.deepEqual(unexpected, [], "the package would ship files outside dist/pkg, the contract and the licences");
  assert.ok(files.includes("dist/pkg/index.js") && files.includes("dist/pkg/index.d.ts") && files.includes("contract/contract.ts"));
  const [zod] = JSON.parse(npm(["pack", at("node_modules", "zod"), "--offline", "--ignore-scripts", "--json", "--pack-destination", scratch], at())) as { filename: string; version?: string }[];
  assert.ok(zod);
  const cwd = join(scratch, "consumer");
  mkdirSync(cwd);
  for (const f of ["run.mjs", "standalone.mts", "tsconfig.json", "zod-globals.d.ts"]) cpSync(at("consumer", f), join(cwd, f));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
  npm(["install", "--ignore-scripts", "--omit=dev", "--omit=peer", "--offline", "--no-audit", "--no-fund", join(scratch, packed.filename), join(scratch, zod.filename)], cwd);
  const installed = Object.keys((JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8")) as { packages: Record<string, unknown> }).packages).filter(Boolean).sort();
  assert.deepEqual(installed, ["node_modules/@chiselkit/calendar", "node_modules/zod"]);
  const listed = execFileSync(process.execPath, [at("node_modules", "typescript", "bin", "tsc"), "-p", ".", "--listFiles"], { cwd, env, encoding: "utf8" }).trim().split("\n");
  const allowed = /\/(typescript[^/]*\/lib\/lib\.[^/]+\.d\.ts|consumer\/node_modules\/@chiselkit\/calendar\/dist\/pkg\/.+\.d\.ts|consumer\/node_modules\/zod\/.+\.d\.c?ts|consumer\/standalone\.mts|consumer\/zod-globals\.d\.ts)$/;
  assert.deepEqual(listed.filter((f) => !allowed.test(f)), [], "the consumer type-checked against something other than the package, zod and the TypeScript libs");
  assert.ok(!listed.some((f) => /@chiselkit\/calendar\/dist\/pkg\/brain\.d\.ts$/.test(f)), "the kit's types must not pull in the Brain binding");
  const raw = execFileSync(process.execPath, ["--no-global-search-paths", "run.mjs"], { cwd, env, input: JSON.stringify(CONSUMER_SCRIPT), encoding: "utf8" });
  const result = JSON.parse(raw) as { roundTrip: { fixedPoint: boolean }; steps: { ok: boolean }[] };
  assert.equal(result.roundTrip.fixedPoint, true, ".ics export -> import -> export must be a fixed point");
  assert.equal(result.steps.filter((s) => !s.ok).length, 1, "exactly the scripted refusal fails");
  const proof = {
    method: "npm pack of @chiselkit/calendar (dist/pkg, the contract, licences) and of the locked zod; npm install --offline of only those two tarballs into an empty folder outside the repository; tsc strict with no ambient types and skipLibCheck false; node --no-global-search-paths run.mjs on the shared consumer script.",
    script: { sha256: sha256(JSON.stringify(CONSUMER_SCRIPT)), steps: CONSUMER_SCRIPT.steps.length, reads: CONSUMER_SCRIPT.reads.map((r) => r.read) },
    isolation: { packageFiles: files.length, installed, zod: zod.filename, typecheck: "strict, exactOptionalPropertyTypes, skipLibCheck false, no ambient types except a URL declaration zod needs", checkedFiles: listed.length },
    result,
  };
  const path = at("proof", "consumer", "standalone.json");
  const text = stableJson(proof);
  if (check) {
    let old = "";
    try {
      old = readFileSync(path, "utf8");
    } catch {}
    if (old !== text) {
      console.error("proof/consumer/standalone.json differs from a fresh run; run node scripts/consumer.ts");
      process.exit(1);
    }
  } else {
    mkdirSync(at("proof", "consumer"), { recursive: true });
    writeFileSync(path, text);
  }
  console.log(`consumer: @chiselkit/calendar + zod only (${files.length} package files); ${CONSUMER_SCRIPT.steps.length} steps, ${CONSUMER_SCRIPT.reads.length} reads and an .ics fixed point with no Brain${check ? " (unchanged)" : " (written)"}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
