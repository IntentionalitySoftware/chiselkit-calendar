// Seeded scenario generator for the free/busy and slot-finding gates (test/slots-properties.test.ts and
// scripts/slots-hosts.ts). Small team calendars around DST days in Chicago, London, Kolkata, New York and
// Lord Howe: zoned, UTC, floating and all-day events, recurrences with overrides, every STATUS / TRANSP /
// PARTSTAT, availability windows (some across the DST hour), external busy intervals, and findSlots
// requests with optional attendees, resource pools, buffers, bounds, steps and preferred ranges.
import { calendarKit, civilFromDays, daysFromCivil, emptyState, type Edit, type Event, type Override, type State } from "../src/index.ts";
import { rng } from "../scripts/lib/recur-corpus.ts";

export const SLOT_SEED = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(new URL("../vectors/slots/seed.json", import.meta.url), "utf8"))) as { seed: string; cases: number; hostCases: number };

export const ZONES = ["America/Chicago", "Europe/London", "Asia/Kolkata", "America/New_York", "Australia/Lord_Howe"] as const;
/** Local dates with an offset change somewhere in ZONES, plus two plain weeks. */
export const DAYS = ["20270314", "20270328", "20271031", "20271107", "20270404", "20271003", "20270615", "20270105"] as const;
export const PERSONS = ["mailto:p0@acme.example", "mailto:p1@acme.example", "mailto:p2@acme.example", "mailto:p3@acme.example"] as const;
export const ROOMS = ["r0", "r1", "r2"] as const;
const inputs = { clockMs: Date.UTC(2026, 11, 16, 12), seed: "1", timeZone: "UTC" };

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const dayNum = (d: string) => daysFromCivil(Number(d.slice(0, 4)), Number(d.slice(4, 6)), Number(d.slice(6, 8)));
export const dateText = (n: number) => {
  const c = civilFromDays(n);
  return `${pad(c.year, 4)}${pad(c.month)}${pad(c.day)}`;
};

export type Scenario = { name: string; state: State; findSlots: Record<string, unknown>; freeBusy: Record<string, unknown> };

export function scenario(i: number, seed = SLOT_SEED.seed): Scenario {
  const r = rng(seed, `case-${i}`);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const chance = (p: number) => r() < p;
  const shuffle = <T>(xs: readonly T[]): T[] => {
    const a = [...xs];
    for (let j = a.length - 1; j > 0; j--) {
      const k = Math.floor(r() * (j + 1));
      [a[j], a[k]] = [a[k] as T, a[j] as T];
    }
    return a;
  };
  const subset = <T>(xs: readonly T[], min = 0) => {
    let out = xs.filter(() => chance(0.5));
    while (out.length < min) out = xs.filter(() => chance(0.5));
    return out;
  };
  const base = dayNum(pick(DAYS));
  const calZone = pick(ZONES);
  const evalZone = chance(0.6) ? undefined : pick(ZONES);
  const ez = evalZone ?? calZone;
  const day = () => base + int(-1, 2);
  const when = (d: number, kind: "zoned" | "utc" | "floating") => {
    const t = `${dateText(d)}T${pad(int(0, 23))}${pad(int(0, 11) * 5)}00`;
    return kind === "zoned" ? `${t}@${pick(ZONES)}` : kind === "utc" ? `${t}Z` : t;
  };
  const att = () =>
    subset(PERSONS).map((addr) => {
      const a: NonNullable<Event["att"]>[number] = { addr: chance(0.15) ? addr.toUpperCase().replace("MAILTO:", "mailto:") : addr };
      const ps = pick([undefined, "ACCEPTED", "DECLINED", "TENTATIVE", "NEEDS-ACTION", "DELEGATED"] as const);
      if (ps) a.ps = ps;
      if (chance(0.1)) a.role = "NON-PARTICIPANT";
      return a;
    });
  const flavour = (o: Partial<Override>) => {
    const status = pick([undefined, undefined, "CONFIRMED", "TENTATIVE", "CANCELLED"] as const);
    if (status) o.status = status;
    if (chance(0.15)) o.transp = "TRANSPARENT";
    if (chance(0.5)) o.org = pick(PERSONS);
    const a = att();
    if (a.length) o.att = a;
    const res = subset(ROOMS);
    if (res.length && chance(0.5)) o.res = res;
  };

  const edits: Edit[] = [
    { op: "addCalendar", id: "c0", calendar: { name: "Owned", owner: PERSONS[0] } },
    { op: "addCalendar", id: "c1", calendar: { name: "Shared" } },
    ...ROOMS.map((id): Edit => ({ op: "addResource", id, resource: { name: id, kind: "room" } })),
  ];
  for (const who of [...PERSONS, ...ROOMS]) {
    if (!chance(0.6)) continue;
    const windows = Array.from({ length: int(1, 2) }, () => {
      const a = int(0, 30) * 30;
      const b = Math.min(1440, a + int(6, 24) * 30);
      const all = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
      return { days: chance(0.5) ? [...all] : subset(all, 1), from: `${pad(Math.floor(a / 60))}${pad(a % 60)}`, to: `${pad(Math.floor(b / 60))}${pad(b % 60)}` };
    });
    const availability: Extract<Edit, { op: "setAvailability" }>["availability"] = { zone: pick(ZONES), windows };
    if (chance(0.2)) availability.start = chance(0.5) ? dateText(base) : when(base, "zoned");
    if (chance(0.15)) availability.end = dateText(base + 2);
    edits.push({ op: "setAvailability", owner: who, availability });
  }
  const n = int(8, 22);
  for (let k = 0; k < n; k++) {
    const kind = pick(["zoned", "zoned", "utc", "floating", "date"] as const);
    const d = day();
    const e: Event = { cal: pick(["c0", "c1"]), start: kind === "date" ? dateText(d) : when(d, kind) };
    if (kind === "date") e.dur = pick(["P1D", "P2D"]);
    else e.dur = `PT${int(1, 36) * 5}M`;
    flavour(e);
    if (chance(0.25)) {
      e.rrule = { freq: "DAILY", count: int(2, 4) };
      if (chance(0.4)) {
        const key = kind === "date" ? dateText(d + 1) : e.start.replace(/^\d{8}/, dateText(d + 1));
        const o: Override = { start: key, dur: e.dur };
        flavour(o);
        e.ov = { [key]: o };
      }
    }
    edits.push({ op: "createEvent", uid: `e${k}@acme.example`, event: e });
  }
  let state = emptyState(calZone);
  for (const edit of edits) {
    const applied = calendarKit.apply(state, [edit], inputs);
    if (applied.ok) state = applied.value.state;
  }

  const wz = pick(ZONES);
  let window: { from: number | string; to: number | string };
  if (chance(0.2)) {
    const from = (base - 1) * 86400 + int(0, 23) * 3600;
    window = { from, to: from + int(36, 72) * 3600 };
  } else window = { from: `${dateText(base - 1)}T${pad(int(0, 12))}0000@${wz}`, to: `${dateText(base + 1)}T${pad(int(12, 23))}0000@${wz}` };
  const external = chance(0.3)
    ? Array.from({ length: int(1, 3) }, () => {
        const who = pick([...PERSONS, ...ROOMS]);
        const from = `${dateText(day())}T${pad(int(0, 22))}${pad(int(0, 3) * 15)}00@${pick(ZONES)}`;
        return { who: who.startsWith("mailto:") && chance(0.3) ? who.toUpperCase().replace("MAILTO:", "mailto:") : who, from, to: from.replace(/T(\d\d)/, (_, h) => `T${pad(Math.min(23, Number(h) + int(1, 3)))}`), ...(chance(0.3) ? { type: "BUSY-TENTATIVE" } : {}) };
      })
    : undefined;

  const people: string[] = shuffle(PERSONS);
  const required = people.slice(0, int(chance(0.15) ? 0 : 1, 3));
  const optional = people.slice(required.length, required.length + int(0, 2));
  const resources: (string | { anyOf: string[] })[] = [];
  if (chance(0.3)) resources.push("r0");
  if (chance(0.4)) resources.push({ anyOf: shuffle(subset(resources.length ? ["r1", "r2"] : ["r0", "r1", "r2"], 1)) });
  if (chance(0.25)) resources.push({ anyOf: chance(0.5) ? ["r2", "r1"] : [pick(["r1", "r2"])] });
  if (chance(0.1)) resources.push({ anyOf: shuffle(["r0", "r1", "r2"]) });
  if (!required.length && !resources.length) required.push(people[0] as string);
  const duration = int(1, 24) * 5;
  const q: Record<string, unknown> = { read: "findSlots", window, duration: `PT${duration}M`, maxResults: 100 };
  if (required.length) q.required = required;
  if (optional.length) q.optional = optional;
  if (resources.length) q.resources = resources;
  if (evalZone) q.evalZone = evalZone;
  if (chance(0.5)) q.bufferBefore = pick(["PT0S", "PT5M", "PT10M", "PT15M", "PT30M"]);
  if (chance(0.5)) q.bufferAfter = pick(["PT0S", "PT5M", "PT10M", "PT15M", "PT30M"]);
  if (chance(0.8)) q.step = pick(["PT5M", "PT15M", "PT20M", "PT30M", "PT1H"]);
  if (chance(0.4)) {
    const lo = int(0, 10) * 60;
    const hi = Math.min(1440, lo + duration + int(0, 12) * 60);
    q.earliest = `${pad(Math.floor(lo / 60))}${pad(lo % 60)}`;
    q.latest = `${pad(Math.floor(hi / 60))}${pad(hi % 60)}`;
  }
  if (chance(0.35))
    q.preferred = chance(0.5)
      ? [{ from: `${pad(int(6, 12))}00`, to: `${pad(int(13, 20))}00`, ...(chance(0.5) ? { days: subset(["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const, 1) } : {}), ...(chance(0.4) ? { zone: pick(ZONES) } : {}) }]
      : [{ window: { from: `${dateText(base)}T000000@${ez}`, to: `${dateText(base)}T${pad(int(8, 23))}0000@${ez}` } }];
  if (chance(0.3)) q.tentative = "free";
  if (external) q.external = external;
  const fb: Record<string, unknown> = { read: "freeBusy", who: [...PERSONS, ...ROOMS, "mailto:nobody@acme.example"], window };
  if (evalZone) fb.evalZone = evalZone;
  if (external) fb.external = external;
  return { name: `case-${i}`, state, findSlots: q, freeBusy: fb };
}
