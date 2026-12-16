import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { at, fail, readJson, sha256, stableLine } from "./lib/common.ts";
import { parseTzif } from "./lib/tzif.ts";
import { buildTzdb, sourceNames } from "./lib/tzdb-build.ts";

type Seed = {
  seed: string;
  fromUtc: string;
  toUtc: string;
  resolvePoints: ("start" | "inside" | "last" | "after")[];
  expandPerZone: { gap: number; overlap: number };
};
type Shift = { zone: string; at: number; before: number; after: number };

const seed = readJson<Seed>(at("vectors", "zones", "seed.json"));
const built = await buildTzdb();
const from = Date.parse(seed.fromUtc) / 1000;
const to = Date.parse(seed.toUtc) / 1000;
if (from !== built.rangeSeconds[0] || to !== built.rangeSeconds[1]) fail("seed range must match tzdb/pin.json generatorRange");

function rng(key: string): () => number {
  const h = sha256(`${seed.seed}\0${key}`);
  let a = parseInt(h.slice(0, 8), 16), b = parseInt(h.slice(8, 16), 16), c = parseInt(h.slice(16, 24), 16), d = parseInt(h.slice(24, 32), 16);
  return () => {
    a |= 0; b |= 0; c |= 0; d |= 0;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

function local(seconds: number): string {
  const d = new Date(seconds * 1000).toISOString();
  return `${d.slice(0, 4)}${d.slice(5, 7)}${d.slice(8, 10)}T${d.slice(11, 13)}${d.slice(14, 16)}${d.slice(17, 19)}`;
}

export function shifts(zone: string): Shift[] {
  const tzif = parseTzif(readFileSync(join(built.range, zone)));
  const out: Shift[] = [];
  for (let i = 1; i < tzif.transitions.length; i++) {
    const t = tzif.transitions[i] as number;
    const before = tzif.types[tzif.typeIndex[i - 1] as number]?.offset as number;
    const after = tzif.types[tzif.typeIndex[i] as number]?.offset as number;
    if (t <= from || t >= to || before === after) continue;
    out.push({ zone, at: t, before, after });
  }
  return out;
}

const { zones } = sourceNames(built);
const resolve: object[] = [];
const expand: object[] = [];
let gaps = 0;
let overlaps = 0;
for (const zone of zones) {
  const random = rng(zone);
  const list = shifts(zone);
  for (const s of list) {
    const kind = s.after > s.before ? "gap" : "overlap";
    kind === "gap" ? gaps++ : overlaps++;
    const start = s.at + Math.min(s.before, s.after);
    const end = s.at + Math.max(s.before, s.after);
    const points = {
      start,
      inside: start + 1 + Math.floor(random() * (end - start - 1)),
      last: end - 1,
      after: end,
    };
    for (const p of seed.resolvePoints) {
      resolve.push({ id: `${zone}@${s.at}/${p}`, kind: "resolve", zone, local: local(points[p]), expectClass: p === "after" ? "ok" : kind });
    }
  }
  for (const kind of ["gap", "overlap"] as const) {
    const candidates = list.filter((s) => (s.after > s.before) === (kind === "gap"));
    const picked = new Set<number>();
    while (picked.size < Math.min(seed.expandPerZone[kind], candidates.length)) picked.add(Math.floor(random() * candidates.length));
    for (const index of [...picked].sort((a, b) => a - b)) {
      const s = candidates[index] as Shift;
      const start = s.at + Math.min(s.before, s.after);
      const span = Math.abs(s.after - s.before);
      const inside = start + Math.floor((random() * span) / 60) * 60;
      const wall = local(inside);
      const time = wall.slice(8);
      const day = Date.UTC(+wall.slice(0, 4), +wall.slice(4, 6) - 1, +wall.slice(6, 8)) / 1000;
      expand.push({ id: `${zone}@${s.at}/daily`, kind: "expand", zone, dtstart: local(day - 2 * 86400).slice(0, 8) + time, rrule: "FREQ=DAILY;COUNT=5" });
      expand.push({ id: `${zone}@${s.at}/weekly`, kind: "expand", zone, dtstart: local(day - 7 * 86400).slice(0, 8) + time, rrule: "FREQ=WEEKLY;COUNT=3" });
    }
  }
}

const dir = at(".cache", "vectors");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "zones-resolve.jsonl"), resolve.map(stableLine).join("\n") + "\n");
writeFileSync(join(dir, "zones-expand.jsonl"), expand.map(stableLine).join("\n") + "\n");
console.log(`zones=${zones.length} gaps=${gaps} overlaps=${overlaps} resolve=${resolve.length} expand=${expand.length}`);
