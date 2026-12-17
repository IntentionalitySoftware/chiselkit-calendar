// Seeded generators for the .ics property tests (seed in vectors/ics-seed.json).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { formatParams } from "../src/ics/content.ts";
import type { Attendee, Availability, CalTime, Event, Override, RdateValue, Rrule, State } from "../src/index.ts";
import { TZDB_VERSION } from "../src/index.ts";

const SEED = (JSON.parse(readFileSync(new URL("../vectors/ics-seed.json", import.meta.url), "utf8")) as { seed: string }).seed;

export function rng(key: string): () => number {
  const h = createHash("sha256").update(`${SEED}\0${key}`).digest("hex");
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

type R = () => number;
const int = (r: R, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T>(r: R, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
const chance = (r: R, p: number) => r() < p;

const PIECES = [
  "a", "Z", "0", " ", ",", ";", ":", "\\", "\"", "'", "^", "\n", "\t", "=", "/", "é", "ü", "ß", "日本語", "中文", "😀", "👩‍💻", "e\u0301",
  "https://zoom.us/j/81234567890?pwd=abc", "https://meet.google.com/abc-defg-hij", "/cc the team", "C:\\Users\\x", "data:text/plain;base64,SGk=",
  "-::~:~::~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~::~:~::-", "Join Zoom Meeting", "Ünïcödé", "\u00a0", "—", "€", "\u2028",
];

export function randomText(r: R, min: number, max: number): string {
  const target = int(r, min, max);
  let s = "";
  while (s.length < target) s += chance(r, 0.6) ? pick(r, PIECES) : String.fromCharCode(int(r, 0x20, 0x7e));
  return s;
}

const ZONES = ["America/Chicago", "America/New_York", "Europe/London", "Europe/Berlin", "Asia/Tokyo", "Asia/Kolkata", "Australia/Lord_Howe", "America/Sao_Paulo", "Pacific/Chatham", "America/Nuuk", "Africa/Casablanca", "Etc/UTC"];
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

type Kind = "date" | "floating" | "utc" | "zoned";
function time(r: R, kind: Kind, zone: string, day: number, minutes: number): CalTime {
  const d = new Date(Date.UTC(2024, 0, 1) + day * 86400000);
  const date = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  if (kind === "date") return date;
  const t = `${date}T${pad(Math.floor(minutes / 60) % 24)}${pad(minutes % 60)}${pad(chance(r, 0.1) ? int(r, 0, 59) : 0)}`;
  return kind === "utc" ? `${t}Z` : kind === "floating" ? t : `${t}@${zone}`;
}

const xName = (r: R) => pick(r, ["X-MICROSOFT-CDO-BUSYSTATUS", "X-GOOGLE-CONFERENCE", "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR", "CLASS", "PRIORITY", "URL", "CONFERENCE", "CREATED", "LAST-MODIFIED", "X-ACME"]);
const xParamName = (r: R) => pick(r, ["X-NUM-GUESTS", "DELEGATED-TO", "MEMBER", "SENT-BY", "LANGUAGE", "X-ACME", "EMAIL", "SCHEDULE-STATUS"]);
const paramString = (r: R, n: number) =>
  formatParams(Array.from({ length: n }, (_, i) => ({ name: `${xParamName(r)}${i ? `-${i}` : ""}`, values: Array.from({ length: int(r, 1, 2) }, () => randomText(r, 0, 20).replace(/\r\n|\r/g, "\n")) })));

function rawLines(r: R, zone: string): string[] {
  const out: string[] = [];
  for (let i = int(r, 0, 4); i > 0; i--) {
    const name = xName(r);
    const params = chance(r, 0.3) ? `;${paramString(r, 1)}` : chance(r, 0.15) ? `;TZID=${zone}` : "";
    out.push(`${name}${params}:${randomText(r, 0, 120).replace(/[\r\n]/g, "")}`);
  }
  if (chance(r, 0.3)) out.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${randomText(r, 1, 30).replace(/[\r\n]/g, "")}`, `TRIGGER:-PT${int(r, 0, 60)}M`, "END:VALARM");
  return out;
}

function attendee(r: R, i: number): Attendee {
  const a: Attendee = { addr: `mailto:p${i}.${int(r, 0, 999)}@example.com` };
  if (chance(r, 0.7)) a.cn = randomText(r, 0, 30).replace(/\r\n|\r/g, "\n");
  if (chance(r, 0.6)) a.role = pick(r, ["CHAIR", "REQ-PARTICIPANT", "OPT-PARTICIPANT", "NON-PARTICIPANT"] as const);
  if (chance(r, 0.6)) a.ps = pick(r, ["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE", "DELEGATED"] as const);
  if (chance(r, 0.4)) a.rsvp = chance(r, 0.5);
  if (chance(r, 0.4)) a.cutype = pick(r, ["INDIVIDUAL", "GROUP", "RESOURCE", "ROOM", "UNKNOWN"] as const);
  if (chance(r, 0.3)) a.x = paramString(r, int(r, 1, 2));
  return a;
}

function fields(r: R, kind: Kind, zone: string, day: number, resIds: string[]): Omit<Override, "range"> {
  const minutes = int(r, 0, 1439);
  const f: Omit<Override, "range"> = { start: time(r, kind, zone, day, minutes) };
  const xp: Record<string, string> = {};
  const roll = r();
  if (roll < 0.45) {
    f.end = kind === "date" ? time(r, kind, zone, day + int(r, 1, 3), 0) : time(r, kind, zone, day + (minutes + 90 > 1439 ? 1 : 0), (minutes + int(r, 15, 90)) % 1440);
    if (kind !== "date" && f.end <= f.start) f.end = time(r, kind, zone, day + 1, minutes);
    if (chance(r, 0.1)) xp.DTEND = paramString(r, 1);
  } else if (roll < 0.75) f.dur = kind === "date" ? pick(r, ["P1D", "P2D", "P1W"]) : pick(r, ["PT30M", "PT1H", "PT1H30M", "P1DT2H", "PT0S", "PT25H", "P2W"]);
  if (chance(r, 0.9)) f.title = randomText(r, 0, 80);
  if (chance(r, 0.5)) f.loc = randomText(r, 0, 60);
  if (chance(r, 0.4)) f.desc = randomText(r, 0, 600);
  if (chance(r, 0.3)) f.status = pick(r, ["TENTATIVE", "CONFIRMED", "CANCELLED"] as const);
  if (chance(r, 0.3)) f.transp = pick(r, ["OPAQUE", "TRANSPARENT"] as const);
  if (chance(r, 0.4)) {
    f.org = `mailto:org${int(r, 0, 99)}@example.com`;
    if (chance(r, 0.5)) xp.ORGANIZER = formatParams([{ name: "CN", values: [randomText(r, 0, 20).replace(/\r\n|\r/g, "\n")] }]);
  }
  if (chance(r, 0.4)) f.att = Array.from({ length: int(r, 1, 6) }, (_, i) => attendee(r, i));
  if (chance(r, 0.2) && resIds.length) f.res = [pick(r, resIds)];
  if (chance(r, 0.3)) {
    f.cat = Array.from({ length: int(r, 1, 4) }, () => randomText(r, 0, 15).replace(/\r\n|\r/g, "\n"));
    if (chance(r, 0.3)) xp.CATEGORIES = "LANGUAGE=en-US";
  }
  if (chance(r, 0.3)) f.seq = int(r, 0, 20);
  for (const k of ["SUMMARY", "LOCATION", "DESCRIPTION", "DTSTART"] as const) {
    const present = k === "SUMMARY" ? f.title : k === "LOCATION" ? f.loc : k === "DESCRIPTION" ? f.desc : f.start;
    if (present !== undefined && chance(r, 0.15)) xp[k] = k === "DESCRIPTION" ? formatParams([{ name: "ALTREP", values: ["cid:part1.0001@example.org"] }]) : paramString(r, 1);
  }
  const x = rawLines(r, zone);
  if (x.length) f.x = x;
  if (Object.keys(xp).length) f.xp = xp;
  return f;
}

function rrule(r: R, kind: Kind, zone: string, day: number): Rrule {
  const rule: Rrule = { freq: pick(r, ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"] as const) };
  if (chance(r, 0.3)) rule.interval = int(r, 2, 4);
  const end = r();
  if (end < 0.3) rule.count = int(r, 1, 50);
  else if (end < 0.6) rule.until = kind === "date" ? time(r, "date", zone, day + 400, 0) : kind === "floating" ? time(r, "floating", zone, day + 400, 0) : time(r, "utc", zone, day + 400, 0);
  if (rule.freq === "WEEKLY" && chance(r, 0.6)) rule.byday = ["MO", "WE", "FR"].slice(0, int(r, 1, 3));
  if (rule.freq === "MONTHLY" && chance(r, 0.5)) {
    rule.byday = [pick(r, ["2TU", "-1FR", "1MO"])];
    if (chance(r, 0.3)) rule.bysetpos = [-1];
  }
  if (rule.freq === "YEARLY" && chance(r, 0.5)) rule.bymonth = [int(r, 1, 12)];
  if (chance(r, 0.2)) rule.wkst = pick(r, ["MO", "SU"] as const);
  return rule;
}

export function randomEvent(r: R, cal: string, resIds: string[]): Event {
  const zone = pick(r, ZONES);
  const kind: Kind = pick(r, ["zoned", "zoned", "zoned", "utc", "date", "floating"]);
  const day = int(r, 0, 1500);
  const ev: Event = { cal, ...fields(r, kind, zone, day, resIds) };
  if (chance(r, 0.4)) {
    ev.rrule = rrule(r, kind, zone, day);
    if (chance(r, 0.4)) ev.exdate = Array.from({ length: int(r, 1, 4) }, (_, i) => time(r, kind, zone, day + 7 * (i + 1), 600));
    if (chance(r, 0.3)) {
      const rd: RdateValue[] = [];
      for (let i = int(r, 1, 3); i > 0; i--) {
        const s = time(r, kind, zone, day + int(r, 1, 300), int(r, 0, 1300));
        if (kind === "date" || chance(r, 0.6)) rd.push(s);
        else if (chance(r, 0.5)) rd.push({ start: s, dur: pick(r, ["PT1H", "P1D", "PT45M"]) });
        else rd.push({ start: s, end: time(r, kind, zone, day + 301, 0) });
      }
      ev.rdate = rd;
    }
    if (chance(r, 0.5)) {
      ev.ov = {};
      for (let i = int(r, 1, 3); i > 0; i--) {
        const key = time(r, kind, zone, day + 7 * int(r, 1, 30), int(r, 0, 1439));
        const o: Override = fields(r, kind, zone, day + 7 * int(r, 1, 30), resIds);
        if (chance(r, 0.2)) o.range = "THISANDFUTURE";
        if (chance(r, 0.1)) o.xp = { ...o.xp, "RECURRENCE-ID": paramString(r, 1) };
        ev.ov[key] = o;
      }
    }
  }
  return ev;
}

function availability(r: R): Availability {
  const zone = pick(r, ZONES.filter((z) => z !== "Etc/UTC"));
  const windows: Availability["windows"] = [];
  for (let i = int(r, 0, 3); i > 0; i--) {
    const from = int(r, 0, 22);
    const days = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"].filter(() => chance(r, 0.5)) as Availability["windows"][number]["days"];
    if (!days.length) days.push("MO");
    windows.push({ days, from: `${pad(from)}${pick(r, ["00", "30"])}`, to: chance(r, 0.2) ? "2400" : `${pad(int(r, from + 1, 23))}00` });
  }
  const a: Availability = { zone, windows };
  if (chance(r, 0.4)) a.start = time(r, "zoned", zone, int(r, 0, 300), 0);
  if (chance(r, 0.3)) a.end = time(r, "zoned", zone, int(r, 400, 900), 0);
  return a;
}

export function randomState(r: R, events: number): State {
  const state: State = {
    v: 1,
    tzdb: TZDB_VERSION,
    zone: pick(r, ZONES),
    cals: { work: { name: "Work" } },
    events: {},
    res: { "room-1": { name: "Room 1", kind: "room", addr: "mailto:room1@example.com" }, "proj": { name: "Projector, big", kind: "equipment" } },
    avail: {},
  };
  if (chance(r, 0.6)) state.cals.work!.x = ["METHOD:PUBLISH", `X-WR-CALNAME:${randomText(r, 1, 20).replace(/[\r\n]/g, "")}`, "BEGIN:VTODO", "UID:todo-1", "SUMMARY:Todo", "END:VTODO"];
  for (let i = 0; i < events; i++) {
    const uid = chance(r, 0.2) ? `calendar/${2020 + i}/event-${i}.ics` : `${randomText(r, 1, 12).replace(/[\x00-\x1f\x7f]/g, "x").trim() || "u"}-${i}@example.com`;
    state.events[uid] = randomEvent(r, "work", ["room-1", "proj"]);
  }
  for (let i = int(r, 0, 2); i > 0; i--) state.avail[chance(r, 0.5) ? `mailto:avail${i}@example.com` : `room-${i}`] = availability(r);
  return state;
}
