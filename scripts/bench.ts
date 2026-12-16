/**
 * Resolver throughput (not part of verify: timings depend on the machine). Usage: npm run bench
 * Inputs are seeded, so every run resolves the same values.
 */
import { createHash } from "node:crypto";
import { getZone, instantToLocal, resolveLocal, zoneNames, type Zone } from "../src/index.ts";

const N = 2_000_000;
const ROUNDS = 5;
const h = createHash("sha256").update("chiselkit-calendar/m1/bench/1").digest();
let state = h.readUInt32LE(0) || 1;
const random = () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) / 4294967296;
};

const names = zoneNames();
const LO = Date.UTC(1970, 0, 1) / 1000;
const HI = Date.UTC(2051, 0, 1) / 1000;
const mixedZones: Zone[] = [];
const mixedTimes = new Float64Array(N);
for (let i = 0; i < N; i++) {
  mixedZones.push(getZone(names[Math.floor(random() * names.length)] as string)!);
  mixedTimes[i] = LO + Math.floor(random() * (HI - LO));
}
const chicago = getZone("America/Chicago")!;
const daily = new Float64Array(N);
const start = Date.UTC(2020, 0, 1, 9, 30) / 1000;
for (let i = 0; i < N; i++) daily[i] = start + (i % 36_500) * 86_400;

function measure(label: string, run: () => number): { label: string; perSecond: number; nsPerOp: number } {
  run();
  let best = Infinity;
  let sink = 0;
  for (let r = 0; r < ROUNDS; r++) {
    const t0 = process.hrtime.bigint();
    sink += run();
    const ns = Number(process.hrtime.bigint() - t0);
    best = Math.min(best, ns);
  }
  if (Number.isNaN(sink)) console.log("");
  return { label, perSecond: Math.round((N / best) * 1e9), nsPerOp: Math.round((best / N) * 10) / 10 };
}

const results = [
  measure("local->instant compatible, random zone, 1970-2050", () => {
    let s = 0;
    for (let i = 0; i < N; i++) s += (mixedZones[i] as Zone).instant(mixedTimes[i] as number, "compatible");
    return s;
  }),
  measure("local->instant skip, random zone, 1970-2050", () => {
    let s = 0;
    for (let i = 0; i < N; i++) {
      const t = (mixedZones[i] as Zone).instant(mixedTimes[i] as number, "skip");
      if (t === t) s += t;
    }
    return s;
  }),
  measure("local->instant skip, America/Chicago daily 09:30 for 100 years", () => {
    let s = 0;
    for (let i = 0; i < N; i++) s += chicago.instant(daily[i] as number, "skip");
    return s;
  }),
  measure("instant->local, random zone, 1970-2050", () => {
    let s = 0;
    for (let i = 0; i < N; i++) s += (mixedZones[i] as Zone).toLocal(mixedTimes[i] as number);
    return s;
  }),
  measure("instant->local, America/Chicago daily for 100 years", () => {
    let s = 0;
    for (let i = 0; i < N; i++) s += chicago.toLocal(daily[i] as number);
    return s;
  }),
  measure("typed resolveLocal (Outcome, by zone name), compatible", () => {
    let s = 0;
    for (let i = 0; i < N; i++) {
      const r = resolveLocal((mixedZones[i] as Zone).name, mixedTimes[i] as number, "compatible");
      if (r.ok && r.value.kind === "instant") s += r.value.instant;
    }
    return s;
  }),
  measure("typed instantToLocal (Outcome, by zone name)", () => {
    let s = 0;
    for (let i = 0; i < N; i++) {
      const r = instantToLocal((mixedZones[i] as Zone).name, mixedTimes[i] as number);
      if (r.ok) s += r.value.local;
    }
    return s;
  }),
];

console.log(JSON.stringify({ node: process.version, platform: `${process.platform}-${process.arch}`, ops: N, rounds: ROUNDS, best: "fastest round", results }, null, 2));
