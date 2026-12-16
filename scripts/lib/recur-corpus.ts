import { createHash } from "node:crypto";
import { compileRule, getZone, localSeconds, civilFromSeconds, zoneNames, type Rrule } from "../../src/index.ts";

/**
 * Seeded generator for the M2 recurrence corpus (vectors/recur/seed.json). Pure: the same seed
 * always gives the same vectors, so scripts/oracle.ts and the tests regenerate them instead of
 * committing inputs. Rules are RFC 5545-valid; classes the kit deliberately treats differently from
 * dateutil (docs/deviations.md O2, O3) are left to hand-written tests.
 */

export type RecurSeed = { seed: string; rules: number; sets: number; fromYear: number; toYear: number };
export type Period = { start: string; end: string } | { start: string; dur: string };
export type RuleVector = { id: string; kind: "expand"; zone?: string; dtstart: string; rrule: string; rdate?: string[]; exdate?: string[]; take?: number };
export type OverrideVector = { rid: string; start: string; end?: string; dur?: string; range?: "THISANDFUTURE"; status?: "CANCELLED" };
export type SetVector = {
  id: string;
  kind: "set";
  zone?: string;
  dtstart: string;
  dtend?: string;
  duration?: string;
  rrule?: string;
  rdate?: (string | Period)[];
  exdate?: string[];
  overrides?: OverrideVector[];
  take?: number;
};

export function rng(seed: string, key: string): () => number {
  const h = createHash("sha256").update(seed + "\0" + key).digest("hex");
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

/** Zones with DST rules people actually live in, plus the awkward ones (half-hour shift, midnight gaps, Southern Hemisphere). */
const HOT = [
  "America/Chicago", "America/New_York", "America/Los_Angeles", "America/Denver", "America/Halifax", "America/St_Johns",
  "America/Havana", "America/Santiago", "America/Sao_Paulo", "America/Mexico_City", "America/Asuncion",
  "Europe/London", "Europe/Berlin", "Europe/Paris", "Europe/Moscow", "Europe/Dublin", "Europe/Lisbon",
  "Asia/Beirut", "Asia/Jerusalem", "Asia/Tehran", "Asia/Gaza", "Africa/Cairo", "Africa/Casablanca",
  "Australia/Sydney", "Australia/Adelaide", "Australia/Lord_Howe", "Pacific/Auckland", "Pacific/Chatham", "Pacific/Apia",
];
const DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const fmt = (wall: number) => {
  const c = civilFromSeconds(wall);
  return pad(c.year, 4) + pad(c.month) + pad(c.day) + "T" + pad(c.hour) + pad(c.minute) + pad(c.second);
};
const fmtDate = (wall: number) => fmt(wall).slice(0, 8);
const utcText = (s: number) => fmt(s) + "Z";

type Ctx = { r: () => number; int: (lo: number, hi: number) => number; pick: <T>(xs: readonly T[]) => T; chance: (p: number) => boolean; some: <T>(xs: readonly T[], lo: number, hi: number) => T[] };
function ctx(r: () => number): Ctx {
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)] as T;
  const some = <T,>(xs: readonly T[], lo: number, hi: number) => {
    const n = Math.min(xs.length, int(lo, hi));
    const out = new Set<T>();
    while (out.size < n) out.add(pick(xs));
    return [...out];
  };
  return { r, int, pick, chance: (p) => r() < p, some };
}

type Start = { kind: "zoned" | "floating" | "date" | "utc"; zone?: string; wall: number };

/** DTSTART: a third of zoned starts sit a few days or weeks before one of the zone's offset changes, at a wall time inside it. */
function start(c: Ctx, seed: RecurSeed, allowDate: boolean): Start {
  const roll = c.r();
  const kind = roll < 0.66 ? "zoned" : roll < 0.78 ? "floating" : roll < 0.9 && allowDate ? "date" : roll < 0.96 ? "utc" : "zoned";
  const randomWall = () => {
    const y = c.int(seed.fromYear, seed.toYear);
    const day = localSeconds({ year: y, month: c.int(1, 12), day: c.int(1, 28), hour: 0, minute: 0, second: 0 });
    const hour = c.chance(0.25) ? c.int(0, 3) : c.int(6, 20);
    return day + hour * 3600 + c.pick([0, 0, 0, 15, 30, 45]) * 60 + (c.chance(0.05) ? c.int(1, 59) : 0);
  };
  if (kind !== "zoned") {
    const wall = randomWall();
    return kind === "date" ? { kind, wall: Math.floor(wall / 86400) * 86400 } : { kind, wall };
  }
  const zone = c.chance(0.65) ? c.pick(HOT) : c.pick(zoneNames());
  const z = getZone(zone);
  if (z && c.chance(0.45)) {
    const lo = localSeconds({ year: seed.fromYear, month: 1, day: 1, hour: 0, minute: 0, second: 0 });
    const hi = localSeconds({ year: seed.toYear, month: 12, day: 31, hour: 0, minute: 0, second: 0 });
    const changes = z.changes(lo, hi);
    if (changes.length) {
      const [at, before, after] = c.pick(changes);
      const startLocal = at + Math.min(before, after);
      const span = Math.abs(after - before);
      const inside = startLocal + Math.floor((c.r() * span) / 60) * 60;
      const back = c.pick([1, 2, 3, 7, 14, 21, 35]) * 86400;
      return { kind, zone, wall: inside - back };
    }
  }
  return { kind, zone, wall: randomWall() };
}

function text(s: Start, wall: number): string {
  return s.kind === "date" ? fmtDate(wall) : s.kind === "utc" ? fmt(wall) + "Z" : fmt(wall);
}

function ruleFor(c: Ctx, s: Start): { parts: Record<string, string>; freq: string } {
  const date = s.kind === "date";
  const freqs = date ? ["YEARLY", "MONTHLY", "WEEKLY", "DAILY"] : ["YEARLY", "MONTHLY", "WEEKLY", "DAILY", "HOURLY", "MINUTELY", "SECONDLY"];
  const weights = date ? [2, 3, 3, 2] : [15, 25, 25, 20, 8, 5, 2];
  let x = c.r() * weights.reduce((a, b) => a + b, 0);
  let freq = freqs[0] as string;
  for (let i = 0; i < freqs.length; i++) {
    x -= weights[i] as number;
    if (x < 0) {
      freq = freqs[i] as string;
      break;
    }
  }
  const p: Record<string, string> = { FREQ: freq };
  const list = (xs: number[]) => xs.sort((a, b) => a - b).join(",");
  const mdays = () => list(c.some([1, 2, 5, 10, 13, 15, 20, 25, 28, -1, -2, -3, -7, -10, c.chance(0.2) ? 29 : 3, c.chance(0.1) ? 31 : 4], 1, 3));
  const months = () => list(c.some([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 1, 4));
  const plain = () => c.some(DAYS, 1, 4).join(",");
  const nth = (max: number) => c.some(DAYS, 1, 2).map((d) => (c.chance(0.4) ? -c.int(1, Math.min(2, max)) : c.int(1, max)) + d).join(",");
  if (c.chance(0.3)) p.INTERVAL = String(freq === "MINUTELY" ? c.pick([2, 5, 7, 15, 45, 90]) : freq === "SECONDLY" ? c.pick([2, 7, 15, 30, 90]) : freq === "HOURLY" ? c.pick([2, 3, 5, 7, 13]) : c.int(2, 4));
  if (c.chance(0.25)) p.WKST = c.pick(DAYS);
  switch (freq) {
    case "YEARLY":
      switch (c.int(0, 8)) {
        case 1: p.BYMONTH = months(); p.BYDAY = nth(4); break;
        case 2: p.BYYEARDAY = list(c.some([1, 2, 50, 100, 150, 200, 256, 300, 365, -1, -2, -100, -306], 1, 3)); break;
        case 3: p.BYWEEKNO = list(c.some([1, 2, 10, 20, 26, 40, 52, 53, -1, -2], 1, 3)); p.BYDAY = plain(); break;
        case 4: p.BYMONTH = months(); p.BYMONTHDAY = mdays(); break;
        case 5: p.BYDAY = nth(c.chance(0.5) ? 5 : 52); break;
        case 6: p.BYMONTH = months(); p.BYDAY = plain(); p.BYSETPOS = list(c.some([1, 2, -1, -2, 3, 10], 1, 2)); break;
        case 7: p.BYMONTHDAY = list(c.some([13, 1, 15, -1], 1, 2)); p.BYDAY = plain(); break;
        case 8: p.BYMONTH = months(); break;
      }
      break;
    case "MONTHLY":
      switch (c.int(0, 6)) {
        case 1: p.BYMONTHDAY = mdays(); break;
        case 2: p.BYDAY = nth(c.chance(0.85) ? 4 : 5); break;
        case 3: p.BYDAY = plain(); p.BYSETPOS = list(c.some([1, 2, 3, -1, -2], 1, 2)); break;
        case 4: p.BYDAY = plain(); p.BYMONTHDAY = mdays(); break;
        case 5: p.BYMONTHDAY = mdays(); p.BYMONTH = months(); break;
        case 6: p.BYDAY = plain(); break;
      }
      break;
    case "WEEKLY":
      switch (c.int(0, 4)) {
        case 1: case 2: p.BYDAY = plain(); break;
        case 3: p.BYDAY = plain(); p.BYMONTH = months(); break;
        case 4: p.BYDAY = c.some(DAYS, 2, 5).join(","); p.BYSETPOS = list(c.some([1, 2, -1], 1, 2)); break;
      }
      break;
    case "DAILY":
      switch (c.int(0, 4)) {
        case 1: p.BYMONTH = months(); break;
        case 2: p.BYDAY = plain(); break;
        case 3: p.BYMONTHDAY = mdays(); break;
      }
      break;
    case "HOURLY":
      if (c.chance(0.5)) p.BYHOUR = list(c.some([0, 1, 2, 3, 6, 9, 12, 13, 17, 21, 23], 1, 4));
      if (c.chance(0.3)) p.BYMINUTE = list(c.some([0, 15, 30, 45], 1, 2));
      if (c.chance(0.3)) p.BYDAY = plain();
      break;
    case "MINUTELY":
      if (c.chance(0.5)) p.BYHOUR = list(c.some([0, 1, 2, 3, 9, 12, 17], 1, 3));
      if (c.chance(0.4)) p.BYMINUTE = list(c.some([0, 5, 10, 15, 30, 45, 59], 1, 3));
      break;
    case "SECONDLY":
      if (c.chance(0.5)) p.BYSECOND = list(c.some([0, 15, 30, 45, 59], 1, 3));
      if (c.chance(0.4)) p.BYMINUTE = list(c.some([0, 1, 30, 59], 1, 2));
      if (c.chance(0.3)) p.BYHOUR = list(c.some([0, 2, 9, 23], 1, 2));
      break;
  }
  if (!date && ["YEARLY", "MONTHLY", "WEEKLY", "DAILY"].includes(freq) && c.chance(0.2)) {
    p.BYHOUR = list(c.some([0, 1, 2, 3, 8, 9, 12, 17, 23], 1, 3));
    if (c.chance(0.5)) p.BYMINUTE = list(c.some([0, 15, 30, 45], 1, 2));
    if (c.chance(0.2) && !p.BYSETPOS) p.BYSETPOS = list(c.some([1, 2, -1], 1, 2));
  }
  return { parts: p, freq };
}

const STEP: Record<string, number> = { YEARLY: 365 * 86400, MONTHLY: 30 * 86400, WEEKLY: 7 * 86400, DAILY: 86400, HOURLY: 3600, MINUTELY: 60, SECONDLY: 1 };

function partsToRrule(parts: Record<string, string>): Rrule {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parts)) {
    const key = k.toLowerCase();
    if (key === "freq" || key === "wkst") out[key] = v;
    else if (key === "byday") out[key] = v.split(",");
    else if (key === "interval") out[key] = Number(v);
    else if (key !== "count" && key !== "until") out[key] = v.split(",").map(Number);
  }
  return out as Rrule;
}

function untilFor(c: Ctx, s: Start, wall: number): string {
  const roll = c.r();
  if (s.kind === "date") return roll < 0.7 ? fmtDate(wall) : utcText(wall + c.pick([0, 8, 23]) * 3600);
  if (s.kind === "floating") return roll < 0.6 ? fmt(wall) : roll < 0.8 ? fmtDate(wall) : utcText(wall);
  if (s.kind === "utc") return roll < 0.8 ? utcText(wall) : roll < 0.9 ? fmtDate(wall) : fmt(wall);
  const z = getZone(s.zone as string);
  const instant = z ? z.instant(wall, "compatible") : wall;
  return roll < 0.75 ? utcText(instant) : roll < 0.88 ? fmtDate(wall) : fmt(wall);
}

export function ruleVectors(seed: RecurSeed): RuleVector[] {
  const out: RuleVector[] = [];
  for (let i = 0; out.length < seed.rules; i++) {
    const c = ctx(rng(seed.seed, "rule/" + i));
    const s = start(c, seed, true);
    const { parts, freq } = ruleFor(c, s);
    if (freq === "WEEKLY" && parts.BYSETPOS) {
      // O3: start on the WKST day so dateutil's truncated first week equals the RFC week.
      const wkst = DAYS.indexOf(parts.WKST ?? "MO");
      const day = Math.floor(s.wall / 86400);
      const wd = (((day + 4) % 7) + 6) % 7;
      s.wall -= ((wd - wkst + 7) % 7) * 86400;
    }
    if (!compileRule(partsToRrule(parts), s.wall, s.kind === "date").ok) continue;
    const step = STEP[freq] as number;
    const subDaily = step < 86400;
    const roll = c.r();
    const v: RuleVector = { id: "recur/" + i + "/" + freq.toLowerCase(), kind: "expand", dtstart: text(s, s.wall), rrule: "" };
    if (s.zone) v.zone = s.zone;
    if (roll < 0.45) parts.COUNT = String(subDaily ? c.int(1, 30) : c.int(1, 40));
    else if (roll < 0.72) {
      const span = subDaily ? c.int(1, 8) * (freq === "HOURLY" ? 86400 : freq === "MINUTELY" ? 3600 : 120) : Math.floor(step * Number(parts.INTERVAL ?? 1) * c.int(1, 30) * (freq === "YEARLY" ? 1.5 : 2.5));
      const latest = localSeconds({ year: 2100, month: 1, day: 1, hour: 0, minute: 0, second: 0 });
      parts.UNTIL = untilFor(c, s, Math.min(latest, s.wall + span + c.int(0, 2) * 60));
    }
    else v.take = c.int(8, 40);
    v.rrule = Object.entries(parts).map(([k, val]) => k + "=" + val).join(";");
    if (c.chance(0.15)) v.rdate = Array.from({ length: c.int(1, 3) }, () => text(s, s.wall + c.int(-3, 60) * (subDaily ? 3600 : 86400) + (s.kind === "date" ? 0 : c.pick([0, 0, 1800, 3600]))));
    if (c.chance(0.2)) {
      const unit = freq === "YEARLY" ? 365 * 86400 : freq === "MONTHLY" ? 28 * 86400 : step * Number(parts.INTERVAL ?? 1);
      v.exdate = Array.from({ length: c.int(1, 3) }, () => text(s, s.wall + c.int(0, 6) * unit));
      if (v.exdate.length && c.chance(0.1) && s.kind !== "date") v.exdate.push(fmtDate(s.wall + 86400 * c.int(0, 5)));
    }
    out.push(v);
  }
  return out;
}

export function setVectors(seed: RecurSeed): SetVector[] {
  const out: SetVector[] = [];
  for (let i = 0; out.length < seed.sets; i++) {
    const c = ctx(rng(seed.seed, "set/" + i));
    const s = start(c, seed, true);
    const date = s.kind === "date";
    const v: SetVector = { id: "set/" + i, kind: "set", dtstart: text(s, s.wall) };
    if (s.zone) v.zone = s.zone;
    if (date) {
      if (c.chance(0.5)) v.dtend = fmtDate(s.wall + c.int(1, 3) * 86400);
    } else if (c.chance(0.5)) v.dtend = text(s, s.wall + c.pick([1800, 3600, 5400, 7200, 86400 + 3600]));
    else if (c.chance(0.8)) v.duration = c.pick(["PT30M", "PT1H", "PT2H30M", "P1D", "PT24H", "P1DT2H"]);
    const interval = c.chance(0.2) ? 2 : 1;
    const days = c.pick([1, 1, 7, 7, 7]) * interval;
    const rruleKind = c.r();
    const counted = rruleKind < 0.5;
    const count = c.int(4, 25);
    if (rruleKind < 0.9) {
      v.rrule = (days % 7 === 0 ? "FREQ=WEEKLY" : "FREQ=DAILY") + (interval > 1 ? ";INTERVAL=" + interval : "");
      if (counted) v.rrule += ";COUNT=" + count;
      else if (c.chance(0.5)) v.rrule += ";UNTIL=" + (date ? fmtDate(s.wall + days * 86400 * count) : untilFor(c, s, s.wall + days * 86400 * count));
      else v.take = c.int(10, 30);
    }
    const nth = (k: number) => s.wall + k * days * 86400;
    if (c.chance(0.3)) {
      v.rdate = Array.from({ length: c.int(1, 3) }, () => {
        const w = s.wall + c.int(1, 40) * 86400 + (date ? 0 : c.pick([0, 3600, 7200]));
        if (date || c.chance(0.4)) return text(s, w);
        return c.chance(0.5) ? { start: text(s, w), end: text(s, w + c.pick([1800, 5400])) } : { start: text(s, w), dur: c.pick(["PT45M", "PT2H", "P1D"]) };
      });
    }
    if (c.chance(0.3)) v.exdate = Array.from({ length: c.int(1, 2) }, () => text(s, nth(c.int(0, 8))));
    if (v.rrule && c.chance(0.8)) {
      const ovs: OverrideVector[] = [];
      const used = new Set<number>();
      for (let j = c.int(1, 3); j > 0; j--) {
        const k = c.int(0, 10);
        if (used.has(k)) continue;
        used.add(k);
        const rid = nth(k) + (c.chance(0.05) && !date ? 1800 : 0);
        const kind = c.r();
        let startWall = rid;
        const o: OverrideVector = { rid: text(s, rid), start: "" };
        if (kind < 0.35) startWall = rid + (date ? c.int(-2, 2) * 86400 : c.pick([-7200, 3600, 5400, 86400, 2 * 86400 + 3600]));
        else if (kind < 0.5) o.status = "CANCELLED";
        else if (kind < 0.65) {
          o.range = "THISANDFUTURE";
          startWall = rid + (date ? c.int(-1, 1) * 86400 : c.pick([-3600, 3600, 7200, 1800]));
        }
        o.start = text(s, startWall);
        if (date) {
          if (c.chance(0.5)) o.end = fmtDate(startWall + c.int(1, 2) * 86400);
        } else if (c.chance(0.6)) o.end = text(s, startWall + c.pick([1800, 3600, 7200]));
        else if (c.chance(0.5)) o.dur = c.pick(["PT15M", "PT1H", "P1D"]);
        ovs.push(o);
      }
      v.overrides = ovs;
    }
    out.push(v);
  }
  return out;
}
