import assert from "node:assert/strict";
import { test } from "node:test";
import { expandAll, getZone, parseDuration, parseTime, readCalendar, toInstant, type Availability, type Event, type Override, type State } from "../src/index.ts";
import { SLOT_SEED, scenario } from "./slots-gen.ts";

// Blocking gate (committed seed vectors/slots/seed.json): every generated findSlots and freeBusy query is
// checked against an independent brute force on a one-minute grid (all generated times are whole minutes).
// The brute force re-derives busy time from the expanded instances, availability, daily bounds and the
// step grid from each minute's local wall time, enumerates resource assignments, and ranks the full
// candidate list. findSlots must return exactly its top results (completeness and ranking), no slot may
// touch a required participant's or chosen resource's busy time including buffers, and every slot lies in
// everyone's availability. Repeated runs must give identical output.

const M = 60;
const DAY = 86_400;
const IDX: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const hm = (s: string) => Number(s.slice(0, 2)) * 3600 + Number(s.slice(2, 4)) * 60;
const utcText = (t: number) => new Date(t * 1000).toISOString().replace(/[-:]/g, "").replace(/\.000/, "");
const secs = (t: string | undefined, d = 0) => {
  if (t === undefined) return d;
  const v = parseDuration(t)!;
  return (v.weeks * 7 + v.days) * DAY + v.seconds;
};
function instant(v: string | number, zone: string): number {
  if (typeof v === "number") return v;
  const t = parseTime(v);
  assert.ok(t.ok);
  const i = toInstant(t.value, { zone });
  assert.ok(i.ok);
  return i.value;
}
const localOf = (zone: string, t: number) => getZone(zone)!.toLocal(t);
const tod = (local: number) => ((local % DAY) + DAY) % DAY;
const wday = (local: number) => (((Math.floor(local / DAY) + 4) % 7) + 7) % 7;

/** 0 free, 1 tentative, 2 busy for each minute of [lo, hi), per participant. */
function levels(s: State, who: string, lo: number, hi: number, zone: string, ext: { who: string; from: number; to: number; type: string }[]): Uint8Array {
  const out = new Uint8Array((hi - lo) / M);
  const res = Object.hasOwn(s.res, who);
  const same = (a: string) => a.toLowerCase() === who.toLowerCase();
  const all = expandAll(s.events, { from: lo, to: hi }, zone);
  assert.ok(all.ok);
  for (const inst of all.value) {
    const e = s.events[inst.uid] as Event;
    const src: Event | Override = inst.source.kind === "override" ? (e.ov![inst.source.key] as Override) : e;
    if (src.status === "CANCELLED" || src.transp === "TRANSPARENT") continue;
    const base = src.status === "TENTATIVE" ? 1 : 2;
    let level = 0;
    if (res) level = (src.res ?? []).includes(who) ? base : 0;
    else {
      const mine = (src.att ?? []).filter((a) => same(a.addr));
      if (mine.length) level = Math.max(...mine.map((a) => (a.ps === "DECLINED" || a.ps === "DELEGATED" || a.role === "NON-PARTICIPANT" ? 0 : a.ps === "TENTATIVE" ? 1 : base)));
      else if ((src.org !== undefined && same(src.org)) || (s.cals[e.cal]?.owner !== undefined && same(s.cals[e.cal]!.owner!))) level = base;
    }
    for (let t = Math.max(lo, inst.from); t < Math.min(hi, inst.to); t += M) out[(t - lo) / M] = Math.max(out[(t - lo) / M] as number, level);
  }
  for (const x of ext) {
    if (res ? x.who !== who : !same(x.who)) continue;
    for (let t = Math.max(lo, x.from); t < Math.min(hi, x.to); t += M) out[(t - lo) / M] = Math.max(out[(t - lo) / M] as number, x.type === "BUSY" ? 2 : 1);
  }
  return out;
}

function availabilityFor(s: State, who: string): Availability | undefined {
  if (Object.hasOwn(s.res, who)) return s.avail[who];
  return s.avail[who] ?? Object.entries(s.avail).filter(([k]) => k.toLowerCase() === who.toLowerCase()).sort(([a], [b]) => (a < b ? -1 : 1))[0]?.[1];
}

function available(a: Availability | undefined, t: number): boolean {
  if (!a) return true;
  const lo = a.start === undefined ? -Infinity : instant(a.start, a.zone);
  const hi = a.end === undefined ? Infinity : instant(a.end, a.zone);
  if (!(t >= lo && t < hi)) return true;
  const l = localOf(a.zone, t);
  return a.windows.some((w) => w.days.some((d) => IDX[d] === wday(l)) && tod(l) >= hm(w.from) && tod(l) < hm(w.to));
}

function bruteSlots(s: State, q: any) {
  const zone = q.evalZone ?? s.zone;
  const F = instant(q.window.from, zone);
  const T = instant(q.window.to, zone);
  const D = secs(q.duration);
  const B = secs(q.bufferBefore);
  const A = secs(q.bufferAfter);
  const step = secs(q.step, 900);
  const ext = (q.external ?? []).map((x: any) => ({ who: x.who, from: instant(x.from, zone), to: instant(x.to, zone), type: x.type ?? "BUSY" }));
  const required: string[] = q.required ?? [];
  const optional: string[] = q.optional ?? [];
  const resources: (string | { anyOf: string[] })[] = q.resources ?? [];
  const specific = resources.filter((x): x is string => typeof x === "string");
  const pools = resources.filter((x): x is { anyOf: string[] } => typeof x !== "string").map((p) => [...new Set(p.anyOf)]);
  const lo = F - B;
  const hi = T + A;
  const who = [...new Set([...required, ...optional, ...specific, ...pools.flat()])];
  const lv = new Map(who.map((w) => [w, levels(s, w, lo, hi, zone, ext)]));
  const thr = q.tentative === "free" ? 2 : 1;
  const verdict = (w: string, st: number, en: number) => {
    const l = lv.get(w)!;
    let worst = 0;
    for (let t = st - B; t < en + A; t += M) worst = Math.max(worst, l[(t - lo) / M] as number);
    if (worst >= thr) return worst === 2 ? "busy" : "tentative";
    const a = availabilityFor(s, w);
    for (let t = st; t < en; t += M) if (!available(a, t)) return "unavailable";
    return "free";
  };
  const inBounds = (t: number) => {
    if (q.earliest === undefined && q.latest === undefined) return true;
    const d = tod(localOf(zone, t));
    return d >= hm(q.earliest ?? "0000") && d < hm(q.latest ?? "2400");
  };
  const preferredAt = (t: number) =>
    (q.preferred ?? []).some((p: any) => {
      if (p.window) return t >= instant(p.window.from, zone) && t < instant(p.window.to, zone);
      const l = localOf(p.zone ?? zone, t);
      return (!p.days || p.days.some((d: string) => IDX[d] === wday(l))) && tod(l) >= hm(p.from) && tod(l) < hm(p.to);
    });
  const hard = [...required, ...specific];
  const blocked = new Map(hard.map((w) => [w, { busy: 0, tentative: 0, unavailable: 0 }]));
  const taken = new Set([...required, ...optional, ...specific].filter((w) => Object.hasOwn(s.res, w)));
  let candidates = 0;
  let outsideBounds = 0;
  let noResource = 0;
  const hits: any[] = [];
  for (let st = F; st + D <= T; st += M) {
    if (tod(localOf(zone, st)) % step !== 0) continue;
    const en = st + D;
    candidates++;
    let inside = true;
    for (let t = st; t < en; t += M) if (!inBounds(t)) inside = false;
    if (!inside) {
      outsideBounds++;
      continue;
    }
    let ok = true;
    for (const w of hard) {
      const v = verdict(w, st, en);
      if (v !== "free") {
        ok = false;
        (blocked.get(w) as any)[v]++;
      }
    }
    if (!ok) continue;
    // Lexicographically first assignment by brute enumeration.
    let picked: string[] | null = null;
    const walk = (i: number, acc: string[]) => {
      if (picked) return;
      if (i === pools.length) {
        picked = acc;
        return;
      }
      for (const id of pools[i]!) if (!taken.has(id) && !acc.includes(id) && verdict(id, st, en) === "free") walk(i + 1, [...acc, id]);
    };
    walk(0, []);
    if (!picked) {
      noResource++;
      continue;
    }
    const free: string[] = [];
    const busy: { who: string; reason: string }[] = [];
    for (const w of optional) {
      const v = verdict(w, st, en);
      if (v === "free") free.push(w);
      else busy.push({ who: w, reason: v });
    }
    let pref = (q.preferred ?? []).length > 0;
    for (let t = st; t < en && pref; t += M) if (!preferredAt(t)) pref = false;
    hits.push({ st, en, free, busy, res: [...specific.map((id) => ({ id, pool: null })), ...(picked as string[]).map((id, i) => ({ id, pool: i }))], pref });
  }
  const key = (h: any) => h.res.map((r: any) => r.id).join("\u0000");
  hits.sort((a, b) => b.free.length - a.free.length || Number(b.pref) - Number(a.pref) || a.st - b.st || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return {
    matched: hits.length,
    hits: hits.slice(0, q.maxResults ?? 10),
    searched: { candidates, outsideBounds, noResource, blocked: hard.map((w) => ({ who: w, ...blocked.get(w)! })) },
    lv,
    lo,
    B,
    A,
  };
}

const CASES = Array.from({ length: SLOT_SEED.cases }, (_, i) => scenario(i));

test("findSlots: complete and ranked against a minute-grid brute force; no busy overlap incl. buffers; inside availability", () => {
  let withResults = 0;
  let total = 0;
  const reasons: Record<string, number> = {};
  for (const c of CASES) {
    const r = readCalendar(c.state, c.findSlots);
    if (!r.ok) {
      reasons[r.code + ":" + String((r.details as any)?.reason ?? "")] = (reasons[r.code + ":" + String((r.details as any)?.reason ?? "")] ?? 0) + 1;
      continue;
    }
    const got = r.value as any;
    const want = bruteSlots(c.state, c.findSlots);
    assert.equal(got.matched, want.matched, `${c.name}: matched`);
    assert.deepEqual(got.searched, want.searched, `${c.name}: search statistics`);
    assert.deepEqual(
      got.results.map((x: any) => ({ start: x.start, end: x.end, free: x.optional.free, busy: x.optional.busy, res: x.resources, pref: x.preferred })),
      want.hits.map((h: any) => ({ start: utcText(h.st), end: utcText(h.en), free: h.free, busy: h.busy, res: h.res, pref: h.pref })),
      `${c.name}: results`,
    );
    // Direct safety checks on each returned slot.
    const q = c.findSlots as any;
    const zone = q.evalZone ?? c.state.zone;
    for (const x of got.results) {
      const st = instant(x.start, zone);
      const en = instant(x.end, zone);
      for (const w of [...(q.required ?? []), ...x.resources.map((p: any) => p.id)]) {
        const l = want.lv.get(w)!;
        for (let t = st - want.B; t < en + want.A; t += M) assert.ok((l[(t - want.lo) / M] as number) < (q.tentative === "free" ? 2 : 1), `${c.name}: ${w} busy at ${utcText(t)}`);
        const a = availabilityFor(c.state, w);
        for (let t = st; t < en; t += M) assert.ok(available(a, t), `${c.name}: ${w} unavailable at ${utcText(t)}`);
      }
    }
    assert.equal(JSON.stringify(readCalendar(c.state, c.findSlots)), JSON.stringify(r), `${c.name}: repeated run differs`);
    total++;
    if (got.count) withResults++;
  }
  // The generator must exercise the gate, not just refusals or empty answers.
  assert.ok(total >= CASES.length * 0.9, `only ${total} of ${CASES.length} cases ran: ${JSON.stringify(reasons)}`);
  assert.ok(withResults >= total * 0.5, `only ${withResults} of ${total} cases returned slots`);
});

test("freeBusy: typed intervals equal the minute-grid busy time; merged, ordered, non-overlapping; unavailable = outside availability", () => {
  for (const c of CASES) {
    const q = c.freeBusy as any;
    const r = readCalendar(c.state, q);
    assert.ok(r.ok, `${c.name}: ${!r.ok && r.code}`);
    const zone = q.evalZone ?? c.state.zone;
    const F = instant(q.window.from, zone);
    const T = instant(q.window.to, zone);
    const ext = (q.external ?? []).map((x: any) => ({ who: x.who, from: instant(x.from, zone), to: instant(x.to, zone), type: x.type ?? "BUSY" }));
    for (const b of (r.value as any).busy) {
      const want = levels(c.state, b.who, F, T, zone, ext);
      const got = new Uint8Array(want.length);
      let prev: any = null;
      for (const iv of b.intervals) {
        const a = instant(iv.from, zone);
        const z = instant(iv.to, zone);
        assert.ok(a < z && a >= F && z <= T, `${c.name}: ${b.who} interval bounds`);
        if (prev) {
          assert.ok(a >= prev.z, `${c.name}: ${b.who} intervals overlap or are unordered`);
          assert.ok(!(a === prev.z && iv.type === prev.type), `${c.name}: ${b.who} adjacent intervals of one type not merged`);
        }
        for (let t = a; t < z; t += M) got[(t - F) / M] = iv.type === "BUSY" ? 2 : 1;
        prev = { z, type: iv.type };
      }
      assert.deepEqual(got, want, `${c.name}: ${b.who} busy minutes`);
      const a = availabilityFor(c.state, b.who);
      const un = new Uint8Array(want.length);
      for (const iv of b.unavailable) for (let t = instant(iv.from, zone); t < instant(iv.to, zone); t += M) un[(t - F) / M] = 1;
      for (let t = F, i = 0; t < T; t += M, i++) assert.equal(un[i], available(a, t) ? 0 : 1, `${c.name}: ${b.who} availability at ${utcText(t)}`);
    }
    assert.equal(JSON.stringify(readCalendar(c.state, q)), JSON.stringify(r));
  }
});
