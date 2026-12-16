import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getZone, linkNames, canonicalZoneName, zoneData, zoneNames, daysFromCivil, type Zone } from "../src/index.ts";
import { footerTransitions, parsePosixTz } from "../src/time/posix.ts";
import { WIDE_RANGE, buildTzdb, buildWideTzif } from "../scripts/lib/tzdb-build.ts";
import { parseTzif, type Tzif } from "../scripts/lib/tzif.ts";

const seed = JSON.parse(readFileSync(new URL("../vectors/time/seed.json", import.meta.url), "utf8")) as {
  seed: string; fromUtc: string; toUtc: string; instantsPerZone: number; farFutureYears: number[];
};
const [LO, HI] = WIDE_RANGE;
assert.equal(Date.parse(seed.fromUtc) / 1000, LO);
assert.equal(Date.parse(seed.toUtc) / 1000, HI);

function rng(key: string): () => number {
  const h = createHash("sha256").update(`${seed.seed}\0${key}`).digest("hex");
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
const between = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo));

const wide = buildWideTzif(await buildTzdb());
const zic = new Map<string, Tzif>(zoneNames().map((z) => [z, parseTzif(readFileSync(join(wide, z)))]));

/** zic's offset changes strictly inside the range, as [instant, before, after]. */
function zicChanges(tz: Tzif): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let i = 1; i < tz.transitions.length; i++) {
    const at = tz.transitions[i] as number;
    const before = tz.types[tz.typeIndex[i - 1] as number]!.offset;
    const after = tz.types[tz.typeIndex[i] as number]!.offset;
    if (at > LO && at < HI && before !== after) out.push([at, before, after]);
  }
  return out;
}
function zicOffset(tz: Tzif, t: number): number {
  let i = -1;
  for (let lo = 0, hi = tz.transitions.length; lo < hi; ) {
    const mid = (lo + hi) >>> 1;
    if ((tz.transitions[mid] as number) <= t) { i = mid; lo = mid + 1; } else hi = mid;
  }
  return tz.types[i < 0 ? 0 : (tz.typeIndex[i] as number)]!.offset;
}

const zones = (): [string, Zone, Tzif][] => zoneNames().map((n) => [n, getZone(n)!, zic.get(n)!]);

test("every offset change from 1900 through 2100 matches an independent zic -b fat build, for every zone", () => {
  let total = 0;
  for (const [name, zone, tz] of zones()) {
    const expected = zicChanges(tz);
    assert.deepEqual(zone.changes(LO, HI), expected, name);
    assert.equal(zone.offsetAt(LO + 1), zicOffset(tz, LO + 1), name);
    for (const [at, before, after] of expected) {
      assert.equal(zone.offsetAt(at - 1), before, name);
      assert.equal(zone.offsetAt(at), after, name);
    }
    total += expected.length;
  }
  assert.ok(total > 30_000, `only ${total} changes`);
});

test("links resolve to their canonical zone; unknown names do not resolve", () => {
  for (const link of linkNames()) assert.equal(getZone(link), getZone(canonicalZoneName(link)!), link);
  assert.equal(getZone("US/Central")?.name, "America/Chicago");
  assert.equal(getZone("Asia/Calcutta")?.name, "Asia/Kolkata");
  assert.equal(getZone("Mars/Olympus_Mons"), undefined);
  assert.equal(getZone("constructor"), undefined);
});

test("gap/overlap classification agrees with zic's transitions (1900-2100, every zone)", () => {
  let checked = 0;
  let crowded = 0;
  for (const [name, zone, tz] of zones()) {
    const r = rng(`classify/${name}`);
    const changes = zicChanges(tz);
    changes.forEach(([at, before, after], i) => {
      const prev = changes[i - 1]?.[0] ?? -Infinity;
      const next = changes[i + 1]?.[0] ?? Infinity;
      if (at - prev < 2 * 86_400 || next - at < 2 * 86_400) { crowded++; return; }
      const start = at + Math.min(before, after);
      const end = at + Math.max(before, after);
      for (const local of [start, between(r, start, end), end - 1]) {
        const info = zone.classify(local);
        if (after > before) {
          assert.deepEqual(info, { class: "gap", instants: [], offsets: [], offsetBefore: before, offsetAfter: after, gapEnd: at }, `${name} ${at} ${local}`);
          assert.equal(zone.instant(local, "compatible"), local - before);
          assert.ok(Number.isNaN(zone.instant(local, "skip")));
        } else {
          assert.deepEqual(info, { class: "overlap", instants: [local - before, local - after], offsets: [before, after] }, `${name} ${at} ${local}`);
          assert.equal(zone.instant(local, "skip"), local - before);
          assert.ok(Number.isNaN(zone.instant(local, "reject")));
        }
        checked++;
      }
      for (const local of [start - 1, end]) {
        const info = zone.classify(local);
        assert.equal(info.class, "ok", `${name} ${at} ${local}`);
        assert.deepEqual(info.offsets, [local === end ? after : before], `${name} ${at} ${local}`);
      }
    });
  }
  assert.ok(checked > 90_000, `only ${checked} points`);
  assert.ok(crowded < 50, `${crowded} transitions within two days of another`);
});

test("instant -> local -> instant round-trips (seeded instants and every transition edge, 1900-2100)", () => {
  let n = 0;
  for (const [name, zone, tz] of zones()) {
    const r = rng(`roundtrip/${name}`);
    const instants: number[] = [];
    for (let i = 0; i < seed.instantsPerZone; i++) instants.push(between(r, LO, HI));
    for (const [at] of zicChanges(tz)) instants.push(at - 1, at, at + 1);
    for (const t of instants) {
      const local = zone.toLocal(t);
      const info = zone.classify(local);
      assert.notEqual(info.class, "gap", `${name} ${t}`);
      assert.ok((info.instants as number[]).includes(t), `${name} ${t}`);
      if (info.class === "ok") {
        for (const mode of ["compatible", "skip", "reject"] as const) assert.equal(zone.instant(local, mode), t, `${name} ${t} ${mode}`);
      } else {
        assert.equal(zone.instant(local, "compatible"), info.instants[0]);
        assert.equal(zone.instant(local, "skip"), info.instants[0]);
      }
      n++;
    }
  }
  assert.ok(n > 100_000);
});

test("offsets are constant and local time is strictly increasing within each zone segment", () => {
  for (const [name, zone] of zones()) {
    const r = rng(`segments/${name}`);
    const cuts = [LO, ...zone.changes(LO, HI).map((c) => c[0]), HI];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i] as number;
      const b = cuts[i + 1] as number;
      const offset = zone.offsetAt(a);
      const xs = [a, b - 1, ...Array.from({ length: 4 }, () => between(r, a, b))].sort((x, y) => x - y);
      let last = -Infinity;
      for (const x of xs) {
        assert.equal(zone.offsetAt(x), offset, `${name} [${a},${b}) at ${x}`);
        const local = zone.toLocal(x);
        assert.ok(local >= last, `${name} local not monotonic at ${x}`);
        last = local;
        if (x + 1 < b) assert.equal(zone.toLocal(x + 1) - local, 1);
      }
      if (i + 2 < cuts.length) assert.notEqual(zone.offsetAt(b), offset, `${name} change at ${b}`);
    }
  }
});

test("far-future instants follow each zone's POSIX footer (400-year periodic reduction)", () => {
  let checked = 0;
  for (const name of zoneNames()) {
    const zone = getZone(name)!;
    const tz = parsePosixTz(zoneData(name)!.footer)!;
    for (const year of seed.farFutureYears) {
      const jan1 = daysFromCivil(year, 1, 1) * 86_400;
      const changes = footerTransitions(tz, year);
      if (changes.length === 0) {
        assert.equal(zone.offsetAt(jan1 + 15_552_000), tz.std, `${name} ${year}`);
        continue;
      }
      for (const [at, after] of changes) {
        assert.equal(zone.offsetAt(at), after, `${name} ${year} at ${at}`);
        const before = after === tz.std ? tz.dst!.offset : tz.std;
        assert.equal(zone.offsetAt(at - 1), before, `${name} ${year} before ${at}`);
        const local = at + Math.min(before, after);
        const info = zone.classify(local);
        assert.equal(info.class, after > before ? "gap" : "overlap", `${name} ${year}`);
        checked++;
      }
    }
  }
  assert.ok(checked > 1_000);
});
