import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const files = (dir: string): string[] =>
  readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
  );
const sources = files("src").filter((f) => f.endsWith(".ts"));
const BINDING = "src/brain.ts";

test("the kit imports only zod and its own modules", () => {
  for (const file of sources.filter((f) => f !== BINDING)) {
    const text = readFileSync(new URL(file, root), "utf8");
    for (const [, spec] of text.matchAll(/from\s+"([^"]+)"/g)) {
      assert.ok(spec === "zod" || spec?.startsWith("./") || spec?.startsWith("../"), `${file} imports ${spec}`);
      assert.ok(!/brain|vendor|oracle/.test(spec ?? ""), `${file} imports ${spec}`);
    }
  }
});

test("the kit never reads host time-zone data or the host clock", () => {
  for (const file of sources) {
    const text = readFileSync(new URL(file, root), "utf8");
    assert.doesNotMatch(text, /\bIntl\b|toLocale\w*String|getTimezoneOffset|Date\.now|new Date\(|Math\.random/, file);
  }
});

test("runtime dependencies are exactly zod", () => {
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies), ["zod"]);
  assert.equal(pkg.license, "MIT OR Apache-2.0");
});

test("only the optional binding imports Brain, and nothing in the kit imports the binding", () => {
  const text = readFileSync(new URL(BINDING, root), "utf8");
  const specs = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1] as string);
  assert.ok(specs.every((s) => s === "@chiselkit/brain" || s.startsWith("./")), specs.join(", "));
  for (const file of sources.filter((f) => f !== BINDING)) assert.doesNotMatch(readFileSync(new URL(file, root), "utf8"), /from\s+"\.\/brain\.ts"|from\s+"\.\.\/brain\.ts"/, file);
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.deepEqual(pkg.exports["."], { types: "./dist/pkg/index.d.ts", default: "./dist/pkg/index.js" });
  assert.deepEqual(pkg.exports["./brain"], { types: "./dist/pkg/brain.d.ts", default: "./dist/pkg/brain.js" });
  const build = readFileSync(new URL("tsconfig.build.json", root), "utf8");
  for (const option of [/"rootDir": "src"/, /"outDir": "dist\/pkg"/, /"include": \["src"\]/]) assert.match(build, option);
});
