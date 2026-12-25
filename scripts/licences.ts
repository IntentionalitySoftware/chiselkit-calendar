import { readFileSync } from "node:fs";
import { at, fail, readJson } from "./lib/common.ts";

const ALLOWED = new Set(["MIT", "Apache-2.0", "MIT OR Apache-2.0", "(MIT OR Apache-2.0)", "Apache-2.0 OR MIT", "(Apache-2.0 OR MIT)"]);
const ORACLE_ALLOWED = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "LGPL-3.0-or-later"]);
const problems: string[] = [];

const lock = readJson<{ packages: Record<string, { version?: string; license?: string; link?: boolean }> }>(at("package-lock.json"));
let npm = 0;
for (const [path, entry] of Object.entries(lock.packages)) {
  if (path === "" || entry.link) continue;
  npm++;
  if (!entry.license || !ALLOWED.has(entry.license)) problems.push(`npm ${path}@${entry.version}: licence ${entry.license ?? "missing"} is not MIT or Apache-2.0`);
}

const oracle = readJson<{ packages: Record<string, { version: string; license: string }> }>(at("oracle", "LICENSES.json"));
const locked = [at("oracle", "uv.lock"), at("oracle", "business", "uv.lock")].flatMap((path) =>
  [...readFileSync(path, "utf8").matchAll(/\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/g)].map((m) => [m[1] as string, m[2] as string] as const),
);
for (const [name, version] of locked) {
  if (name === "chiselkit-calendar-oracle" || name === "chiselkit-calendar-business-oracle") continue;
  const entry = oracle.packages[name];
  if (!entry) problems.push(`oracle ${name}@${version}: not reviewed in oracle/LICENSES.json`);
  else if (entry.version !== version) problems.push(`oracle ${name}: locked ${version}, reviewed ${entry.version}`);
  else if (!ORACLE_ALLOWED.has(entry.license)) problems.push(`oracle ${name}: licence ${entry.license} is not allowed even as an external oracle`);
}

if (problems.length) fail(problems.join("\n"));
console.log(`licences: ${npm} npm packages are MIT or Apache-2.0; ${locked.length - 2} oracle packages reviewed`);
