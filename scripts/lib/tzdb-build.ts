import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { at, listFiles, readJson, sha256 } from "./common.ts";

export type Pin = {
  version: string;
  released: string;
  files: { name: string; url: string; sha256: string }[];
  sources: string[];
  generatorRange: { fromUtc: string; toUtc: string };
};

export const pin = readJson<Pin>(at("tzdb", "pin.json"));

export type Built = {
  dir: string;
  src: string;
  slim: string;
  range: string;
  zic: string;
  rangeSeconds: [number, number];
};

const seconds = (iso: string) => Date.parse(iso) / 1000;

async function download(file: Pin["files"][number], dest: string): Promise<void> {
  if (!existsSync(dest)) {
    const response = await fetch(file.url);
    if (!response.ok) throw new Error(`download failed ${response.status} ${file.url}`);
    writeFileSync(dest, new Uint8Array(await response.arrayBuffer()));
  }
  const actual = sha256(readFileSync(dest));
  if (actual !== file.sha256) {
    rmSync(dest);
    throw new Error(`SHA-256 mismatch for ${file.name}: expected ${file.sha256}, got ${actual}`);
  }
}

export async function buildTzdb(): Promise<Built> {
  const dir = at(".cache", "tzdb", pin.version);
  const downloads = join(dir, "downloads");
  mkdirSync(downloads, { recursive: true });
  for (const file of pin.files) await download(file, join(downloads, file.name));
  const stamp = join(dir, "build.stamp");
  const src = join(dir, "src");
  const slim = join(dir, "zoneinfo");
  const range = join(dir, "zoneinfo-range");
  const rangeSeconds: [number, number] = [seconds(pin.generatorRange.fromUtc), seconds(pin.generatorRange.toUtc)];
  const key = sha256(JSON.stringify(pin));
  if (!existsSync(stamp) || readFileSync(stamp, "utf8") !== key) {
    for (const d of [src, slim, range]) rmSync(d, { recursive: true, force: true });
    mkdirSync(src, { recursive: true });
    for (const file of pin.files) execFileSync("tar", ["-xzf", join(downloads, file.name), "-C", src]);
    execFileSync("make", ["-s", "zic"], { cwd: src, stdio: ["ignore", "ignore", "inherit"] });
    execFileSync(join(src, "zic"), ["-d", slim, "-b", "slim", ...pin.sources], { cwd: src });
    execFileSync(
      join(src, "zic"),
      ["-d", range, "-b", "fat", "-r", `@${rangeSeconds[0]}/@${rangeSeconds[1]}`, ...pin.sources],
      { cwd: src },
    );
    writeFileSync(stamp, key);
  }
  const zic = execFileSync(join(src, "zic"), ["--version"], { encoding: "utf8" }).trim();
  const version = readFileSync(join(src, "version"), "utf8").trim();
  if (version !== pin.version) throw new Error(`tzdata version file says ${version}, pin says ${pin.version}`);
  return { dir, src, slim, range, zic, rangeSeconds };
}

export function sourceNames(built: Built): { zones: string[]; links: Record<string, string> } {
  const zones: string[] = [];
  const links: Record<string, string> = {};
  for (const source of pin.sources) {
    for (const line of readFileSync(join(built.src, source), "utf8").split("\n")) {
      const fields = line.replace(/#.*/, "").trim().split(/\s+/);
      if (fields[0] === "Zone" && fields[1]) zones.push(fields[1]);
      if (fields[0] === "Link" && fields[1] && fields[2]) links[fields[2]] = fields[1];
    }
  }
  zones.sort();
  const resolved: Record<string, string> = {};
  for (const name of Object.keys(links).sort()) {
    let target = links[name] as string;
    for (let hops = 0; links[target] !== undefined && hops < 8; hops++) target = links[target] as string;
    if (!zones.includes(target)) throw new Error(`link ${name} -> ${target} has no zone`);
    resolved[name] = target;
  }
  return { zones, links: resolved };
}

export function treeDigest(dir: string): string {
  return sha256(listFiles(dir).map((f) => `${f}\t${sha256(readFileSync(join(dir, f)))}\n`).join(""));
}
