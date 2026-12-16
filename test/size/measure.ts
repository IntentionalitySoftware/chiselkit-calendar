// Measures canonical state bytes per event on synthetic, licence-clean data shaped after real
// Google, Outlook and Apple exports. Run: node test/size/measure.ts [--check]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { State, type Event, type State as CalendarState } from "../../src/index.ts";

const BRAIN_STATE_CAP = 4 * 1024 * 1024;
const SEED = "chiselkit-calendar/p0/size/1";
const N = 2000;
const out = new URL("../../docs/size.json", import.meta.url);
const check = process.argv.includes("--check");

function rng(key: string) {
  let s = parseInt(createHash("sha256").update(`${SEED}\0${key}`).digest("hex").slice(0, 8), 16);
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = "planning review sync weekly design budget roadmap hiring interview launch retro customer onboarding standup quarterly board offsite lunch dentist school pickup training workshop demo kickoff check-in project alpha beta platform mobile infra security finance legal marketing sales support".split(" ");
const NAMES = "Ana Ben Chloe Dev Elif Femi Grace Hiro Ines Jon Kofi Lena Mia Nils Omar Priya Quinn Rosa Sam Tara Uma Vik Wen Yara Zoe".split(" ");
const ZONES = ["America/Chicago", "America/New_York", "Europe/London", "Europe/Berlin", "Asia/Tokyo", "America/Los_Angeles", "Australia/Sydney"];

type Gen = () => number;
const pick = <T>(r: Gen, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
const words = (r: Gen, min: number, max: number) => {
  const n = min + Math.floor(r() * (max - min + 1));
  const w = Array.from({ length: n }, () => pick(r, WORDS));
  return w.join(" ").replace(/^./, (c) => c.toUpperCase());
};
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const time = (r: Gen, zone: string, dayOffset = 0) => {
  const day = 1 + Math.floor(r() * 27) + dayOffset;
  const hour = 8 + Math.floor(r() * 9);
  return { date: `2027${pad(1 + Math.floor(r() * 12))}${pad(Math.min(day, 28))}`, hour, zone };
};
const at = (t: { date: string; hour: number; zone: string }, minutes = 0) =>
  `${t.date}T${pad(t.hour + Math.floor(minutes / 60))}${pad(minutes % 60)}00@${t.zone}`;
const email = (r: Gen) => `${pick(r, NAMES).toLowerCase()}.${pick(r, NAMES).toLowerCase()}@example.com`;
const uid = (r: Gen, i: number) => `${createHash("sha256").update(`${i}:${r()}`).digest("hex").slice(0, 26)}@google.com`;

function simple(r: Gen): Event {
  const zone = pick(r, ZONES);
  const t = time(r, zone);
  const e: Event = { cal: "primary", start: at(t), end: at(t, r() < 0.5 ? 30 : 60), title: words(r, 1, 5) };
  if (r() < 0.5) e.loc = `${words(r, 1, 3)}, Floor ${1 + Math.floor(r() * 9)}`;
  if (r() < 0.3) e.desc = words(r, 10, 60);
  return e;
}

function recurring(r: Gen): Event {
  const e = simple(r);
  e.rrule = { freq: "WEEKLY", byday: [pick(r, ["MO", "TU", "WE", "TH", "FR"] as const)], ...(r() < 0.3 ? { until: "20281231T235959Z" } : {}) };
  const zone = e.start.split("@")[1] as string;
  const base = e.start.slice(0, 8);
  const shift = (k: number) => `${base.slice(0, 4)}${pad(Math.min(12, +base.slice(4, 6) + k))}${base.slice(6, 8)}${e.start.slice(8, 15)}@${zone}`;
  e.exdate = [shift(1), shift(2), shift(4)];
  e.ov = {};
  for (let k = 3; k < 7; k++) {
    const rid = shift(k);
    e.ov[rid] = { start: rid.replace(/T(\d\d)/, (_, h) => `T${pad(Math.min(20, +h + 1))}`), ...(k % 2 ? { title: `${e.title} (moved)` } : {}) };
  }
  return e;
}

function withAttendees(r: Gen): Event {
  const e = simple(r);
  const org = email(r);
  e.org = `mailto:${org}`;
  e.att = [{ addr: `mailto:${org}`, cn: pick(r, NAMES), role: "CHAIR", ps: "ACCEPTED" }];
  for (let k = 0; k < 7; k++) e.att.push({ addr: `mailto:${email(r)}`, cn: `${pick(r, NAMES)} ${pick(r, NAMES)}`, role: "REQ-PARTICIPANT", ps: pick(r, ["ACCEPTED", "NEEDS-ACTION", "TENTATIVE", "DECLINED"] as const), rsvp: true });
  e.desc = words(r, 40, 80);
  return e;
}

function withUnknown(r: Gen): Event {
  const e = withAttendees(r);
  const stamp = `2026${pad(1 + Math.floor(r() * 12))}${pad(1 + Math.floor(r() * 28))}T${pad(Math.floor(r() * 24))}0000Z`;
  e.x = [
    `DTSTAMP:${stamp}`,
    `CREATED:${stamp}`,
    `LAST-MODIFIED:${stamp}`,
    "CLASS:PUBLIC",
    "PRIORITY:5",
    "X-MICROSOFT-CDO-BUSYSTATUS:BUSY",
    "X-MICROSOFT-CDO-INTENDEDSTATUS:BUSY",
    "X-MICROSOFT-CDO-IMPORTANCE:1",
    "X-MICROSOFT-DISALLOW-COUNTER:FALSE",
    "X-MICROSOFT-DONOTFORWARDMEETING:FALSE",
    `X-GOOGLE-CONFERENCE:meet.google.com/${createHash("sha256").update(stamp + r()).digest("hex").slice(0, 10)}`,
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:Reminder",
    "TRIGGER:-PT15M",
    "END:VALARM",
  ];
  return e;
}

const PROFILES = { simple, recurring, withAttendees, withUnknown } as const;
const MIX = { simple: 0.6, recurring: 0.2, withAttendees: 0.15, withUnknown: 0.05 } as const;

function bytes(value: unknown): number {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return Buffer.byteLength(JSON.stringify(sort(value)));
}

function build(make: (r: Gen) => Event, key: string, n: number): CalendarState {
  const r = rng(key);
  const state: CalendarState = { v: 1, zone: "America/Chicago", cals: { primary: { name: "Primary" } }, events: {}, res: {}, avail: {} };
  for (let i = 0; i < n; i++) state.events[uid(r, i)] = make(r);
  const parsed = State.safeParse(state);
  if (!parsed.success) throw new Error(`${key}: synthetic state is invalid: ${parsed.error.message}`);
  return state;
}

const empty = bytes(build(simple, "empty", 0));
const profiles: Record<string, { bytesPerEvent: number; eventsUnderBrainCap: number }> = {};
const states: Record<string, CalendarState> = {};
for (const [name, make] of Object.entries(PROFILES)) {
  const state = build(make, name, N);
  states[name] = state;
  const per = Math.ceil((bytes(state) - empty) / N);
  profiles[name] = { bytesPerEvent: per, eventsUnderBrainCap: Math.floor((BRAIN_STATE_CAP - empty) / per) };
}
const mixPer = Math.ceil(Object.entries(MIX).reduce((s, [k, w]) => s + w * (profiles[k]?.bytesPerEvent ?? 0), 0));
const worst = Math.max(...Object.values(profiles).map((p) => p.bytesPerEvent));

const result: Record<string, unknown> = {
  method: `canonical JSON (sorted keys, no whitespace; byte-identical to Brain canonical()) of a ${N}-event state per profile, minus the empty state (${empty} bytes), divided by ${N}. Synthetic data, seed ${SEED}; no licence-clean real exports were available.`,
  brainStateCap: BRAIN_STATE_CAP,
  profiles,
  mix: { weights: MIX, bytesPerEvent: mixPer, eventsUnderBrainCap: Math.floor((BRAIN_STATE_CAP - empty) / mixPer) },
  worstProfileBytesPerEvent: worst,
};

// Optional cross-check with Brain's own canonical() when the local file: pin is installed (never in CI).
const brainEntry = new URL("../../node_modules/@chiselkit/brain/src/common.ts", import.meta.url);
if (existsSync(brainEntry)) {
  const { canonical } = (await import(brainEntry.href)) as { canonical: (v: unknown) => string };
  for (const [name, state] of Object.entries(states)) {
    if (Buffer.byteLength(canonical(state)) !== bytes(state)) throw new Error(`${name}: byte count differs from Brain canonical()`);
  }
  const refused = (value: string) => {
    try {
      canonical({ loc: value });
      return false;
    } catch {
      return true;
    }
  };
  const probes = {
    "LOCATION https://zoom.us/j/81234567890": "https://zoom.us/j/81234567890",
    "LOCATION https://meet.google.com/abc-defg-hij": "https://meet.google.com/abc-defg-hij",
    "DESCRIPTION starting with /cc": "/cc the team",
    "UID shaped like a path": "calendar/2027/standup.ics",
    "ATTACH data: URI": "data:text/plain;base64,SGk=",
    "LOCATION meet.google.com/abc-defg-hij": "meet.google.com/abc-defg-hij",
    "LOCATION Room 4B": "Room 4B",
  };
  result.brainCanonicalRefuses = Object.fromEntries(Object.entries(probes).map(([k, v]) => [k, refused(v)]));
} else if (check) {
  const committed = JSON.parse(readFileSync(out, "utf8"));
  if (committed.brainCanonicalRefuses) result.brainCanonicalRefuses = committed.brainCanonicalRefuses;
}

const text = JSON.stringify(result, null, 2) + "\n";
if (check) {
  if (readFileSync(out, "utf8") !== text) {
    console.error("docs/size.json differs from a fresh measurement; run node test/size/measure.ts");
    process.exit(1);
  }
  console.log("size: docs/size.json reproduces");
} else {
  writeFileSync(out, text);
  console.log(text);
}
