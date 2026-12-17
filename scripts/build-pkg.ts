// npm run build:pkg (and prepack): emits the published package to dist/pkg (tsconfig.build.json), then
// rewrites the .ts specifiers TypeScript keeps in declaration files to .js so consumers resolve them. The
// vendored Brain types (the "@chiselkit/brain" path mapping) are type-only .ts files, so tsc also emits empty
// .js and .d.ts beside them; those are removed, and any other emit outside dist/pkg fails the build.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { at, listFiles } from "./lib/common.ts";

export function buildPackage(): void {
  rmSync(at("dist", "pkg"), { recursive: true, force: true });
  const strays = ["types", "ports"].flatMap((m) => [".js", ".d.ts"].map((e) => at("vendor", "brain-types", m + e)));
  const existing = strays.filter((f) => existsSync(f));
  if (existing.length) throw new Error(`build:pkg: refusing to overwrite ${existing.join(", ")}`);
  const out = execFileSync(process.execPath, [at("node_modules", "typescript", "bin", "tsc"), "-p", at("tsconfig.build.json"), "--listEmittedFiles"], { cwd: at(), encoding: "utf8" });
  const emitted = out.split("\n").filter((l) => l.startsWith("TSFILE: ")).map((l) => resolve(l.slice(8).trim()));
  const outside = emitted.filter((f) => !f.startsWith(at("dist", "pkg") + "/"));
  for (const f of outside) rmSync(f);
  const unexpected = outside.filter((f) => !strays.includes(f));
  if (unexpected.length) throw new Error(`build:pkg: tsc emitted outside dist/pkg: ${unexpected.join(", ")}`);
  for (const f of listFiles(at("dist", "pkg"))) {
    if (!f.endsWith(".d.ts")) continue;
    const path = at("dist", "pkg", f);
    const text = readFileSync(path, "utf8");
    const fixed = text.replace(/(from\s+|import\()(["'])(\.{1,2}\/[^"']+)\.ts\2/g, (_m, lead, q, spec) => `${lead}${q}${spec}.js${q}`);
    if (fixed !== text) writeFileSync(path, fixed);
  }
}

if (import.meta.main) {
  buildPackage();
  console.log(`build:pkg: dist/pkg (${listFiles(at("dist", "pkg")).length} files)`);
}
