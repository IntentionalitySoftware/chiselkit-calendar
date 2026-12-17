import { utf8Length } from "../canonical.ts";
import { ENGINE } from "../engine.ts";
import { failure, type Outcome } from "../errors.ts";
import { LIMITS } from "../limits.ts";
import { CalAddress, type Attendee, type Availability, type CalTime, type Event, type Override, type RdateValue, type Resource, type Rrule, type State } from "../schema.ts";
import { civilFromDays, civilFromSeconds, daysFromCivil, weekday } from "../time/civil.ts";
import { parseTime, toInstant } from "../time/value.ts";
import { encodeParamValue, escapeText, foldLine, parseLine } from "./content.ts";
import { rawUnits } from "./import.ts";
import { vtimezoneLines } from "./vtimezone.ts";

export type ExportOptions = {
  /** Calendar to export; all calendars when absent. */
  cal?: string;
  /** Host clock (Brain Inputs.clockMs); every DTSTAMP is this instant. */
  clockMs: number;
  /** Page cursor: export events whose UID sorts after this (the previous page's `next`). */
  after?: string;
  /** Page budget in UTF-8 bytes (default maxIcsBytes, so each page can be imported back). A page always holds at least one event. */
  maxBytes?: number;
};

export type Exported = { ics: string; bytes: number; events: number; next: string | null };

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const fmtUtc = (s: number) => {
  const c = civilFromSeconds(s);
  return `${pad(c.year, 4)}${pad(c.month)}${pad(c.day)}T${pad(c.hour)}${pad(c.minute)}${pad(c.second)}Z`;
};
const fmtDay = (day: number) => {
  const c = civilFromDays(day);
  return `${pad(c.year, 4)}${pad(c.month)}${pad(c.day)}`;
};
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const xpOf = (xp: Record<string, string> | undefined, name: string) => (xp?.[name] ? `;${xp[name]}` : "");

/** Zones and the earliest year each is used in. */
type ZoneUse = Map<string, number>;
function useTime(t: CalTime | undefined, zones: ZoneUse) {
  if (!t) return;
  const at = t.indexOf("@");
  if (at < 0) return;
  const zone = t.slice(at + 1);
  const year = Number(t.slice(0, 4));
  zones.set(zone, Math.min(zones.get(zone) ?? Infinity, year));
}

/** "NAME;TZID=zone;xp:local" / "NAME;VALUE=DATE;xp:date" / "NAME;xp:utc-or-floating". */
function timeProp(name: string, t: CalTime, extra = ""): string {
  const at = t.indexOf("@");
  if (at >= 0) return `${name};TZID=${t.slice(at + 1)}${extra}:${t.slice(0, at)}`;
  if (t.length === 8) return `${name};VALUE=DATE${extra}:${t}`;
  return `${name}${extra}:${t}`;
}

function shape(t: CalTime): string {
  const at = t.indexOf("@");
  return at >= 0 ? `@${t.slice(at + 1)}` : t.length === 8 ? "D" : t.endsWith("Z") ? "U" : "F";
}
const localText = (t: CalTime) => (t.includes("@") ? t.slice(0, t.indexOf("@")) : t);

/** RDATE/EXDATE lines: consecutive values with the same value type and zone share a line. */
function listProps(name: string, values: readonly RdateValue[], extra: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < values.length) {
    const first = values[i] as RdateValue;
    const period = typeof first !== "string";
    const key = (v: RdateValue) => (typeof v === "string" ? shape(v) : `P${shape(v.start)}`);
    const k = key(first);
    const group: string[] = [];
    while (i < values.length && key(values[i] as RdateValue) === k) {
      const v = values[i] as RdateValue;
      group.push(typeof v === "string" ? localText(v) : `${localText(v.start)}/${"end" in v ? localText(v.end) : v.dur}`);
      i++;
    }
    const start = typeof first === "string" ? first : first.start;
    const zone = start.includes("@") ? `;TZID=${start.slice(start.indexOf("@") + 1)}` : "";
    const value = period ? ";VALUE=PERIOD" : start.length === 8 ? ";VALUE=DATE" : "";
    out.push(`${name}${value}${zone}${extra}:${group.join(",")}`);
  }
  return out;
}

const RRULE_ORDER: [keyof Rrule, string][] = [
  ["freq", "FREQ"], ["until", "UNTIL"], ["count", "COUNT"], ["interval", "INTERVAL"], ["bysecond", "BYSECOND"], ["byminute", "BYMINUTE"],
  ["byhour", "BYHOUR"], ["byday", "BYDAY"], ["bymonthday", "BYMONTHDAY"], ["byyearday", "BYYEARDAY"], ["byweekno", "BYWEEKNO"],
  ["bymonth", "BYMONTH"], ["bysetpos", "BYSETPOS"], ["wkst", "WKST"],
];

/** RRULE text in a fixed part order. A zoned UNTIL is written in UTC (RFC 5545 3.3.10). */
export function formatRrule(rule: Rrule): string {
  const parts: string[] = [];
  for (const [key, name] of RRULE_ORDER) {
    const v = rule[key];
    if (v === undefined) continue;
    let text: string;
    if (key === "until" && typeof v === "string" && v.includes("@")) {
      const parsed = parseTime(v);
      const instant = parsed.ok ? toInstant(parsed.value) : undefined;
      text = instant?.ok ? fmtUtc(instant.value) : v.slice(0, v.indexOf("@"));
    } else text = Array.isArray(v) ? v.join(",") : String(v);
    parts.push(`${name}=${text}`);
  }
  return parts.join(";");
}

function attendeeLine(a: Attendee): string {
  const params: string[] = [];
  if (a.cutype) params.push(`CUTYPE=${a.cutype}`);
  if (a.role) params.push(`ROLE=${a.role}`);
  if (a.ps) params.push(`PARTSTAT=${a.ps}`);
  if (a.rsvp !== undefined) params.push(`RSVP=${a.rsvp ? "TRUE" : "FALSE"}`);
  if (a.cn !== undefined) params.push(`CN=${encodeParamValue(a.cn)}`);
  if (a.x) params.push(a.x);
  return `ATTENDEE${params.length ? ";" + params.join(";") : ""}:${a.addr}`;
}

/** Raw lines as stored, properties first, then components (the order import stores them in). */
function rawLines(x: readonly string[] | undefined): string[] {
  if (!x?.length) return [];
  const units = rawUnits(x);
  const isComp = (u: string[]) => /^BEGIN:/i.test(u[0] as string);
  return [...units.filter((u) => !isComp(u)), ...units.filter(isComp)].flat();
}

function useRaw(lines: readonly string[] | undefined, zones: ZoneUse, fallbackYear: number) {
  for (const line of lines ?? []) {
    if (!/;TZID=/i.test(line)) continue;
    const p = parseLine(line, 0);
    if (!p.ok) continue;
    const tz = p.value.params.find((x) => x.name === "TZID")?.values[0];
    if (!tz || !parseTime(`20000101T000000@${tz}`).ok) continue;
    const m = /(\d{4})\d{4}/.exec(p.value.value);
    zones.set(tz, Math.min(zones.get(tz) ?? Infinity, m ? Number(m[1]) : fallbackYear));
  }
}

type Fields = Omit<Override, "range">;

function instanceLines(e: Fields, out: string[]) {
  const xp = e.xp;
  out.push(timeProp("DTSTART", e.start, xpOf(xp, "DTSTART")));
  if (e.end !== undefined) out.push(timeProp("DTEND", e.end, xpOf(xp, "DTEND")));
  if (e.dur !== undefined) out.push(`DURATION${xpOf(xp, "DURATION")}:${e.dur}`);
}

function detailLines(e: Fields, resources: State["res"], out: string[]) {
  const xp = e.xp;
  if (e.title !== undefined) out.push(`SUMMARY${xpOf(xp, "SUMMARY")}:${escapeText(e.title)}`);
  if (e.loc !== undefined) out.push(`LOCATION${xpOf(xp, "LOCATION")}:${escapeText(e.loc)}`);
  if (e.desc !== undefined) out.push(`DESCRIPTION${xpOf(xp, "DESCRIPTION")}:${escapeText(e.desc)}`);
  if (e.status !== undefined) out.push(`STATUS${xpOf(xp, "STATUS")}:${e.status}`);
  if (e.transp !== undefined) out.push(`TRANSP${xpOf(xp, "TRANSP")}:${e.transp}`);
  if (e.org !== undefined) out.push(`ORGANIZER${xpOf(xp, "ORGANIZER")}:${e.org}`);
  for (const a of e.att ?? []) out.push(attendeeLine(a));
  const named: string[] = [];
  for (const id of e.res ?? []) {
    const r: Resource | undefined = resources[id];
    if (!r) continue;
    if (r.addr) out.push(`ATTENDEE;CUTYPE=${r.kind === "room" ? "ROOM" : "RESOURCE"};ROLE=NON-PARTICIPANT;CN=${encodeParamValue(r.name)}:${r.addr}`);
    else named.push(escapeText(r.name));
  }
  if (e.cat?.length) out.push(`CATEGORIES${xpOf(xp, "CATEGORIES")}:${e.cat.map(escapeText).join(",")}`);
  if (e.seq !== undefined) out.push(`SEQUENCE${xpOf(xp, "SEQUENCE")}:${e.seq}`);
  if (named.length) out.push(`RESOURCES:${named.join(",")}`);
  out.push(...rawLines(e.x));
}

/** VEVENT lines for a series: the master, then its overrides by RECURRENCE-ID. */
export function eventLines(uid: string, e: Event, stamp: string, resources: State["res"]): string[] {
  const out: string[] = ["BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${stamp}`];
  instanceLines(e, out);
  if (e.rrule) out.push(`RRULE${xpOf(e.xp, "RRULE")}:${formatRrule(e.rrule)}`);
  if (e.rdate?.length) out.push(...listProps("RDATE", e.rdate, xpOf(e.xp, "RDATE")));
  if (e.exdate?.length) out.push(...listProps("EXDATE", e.exdate, xpOf(e.xp, "EXDATE")));
  detailLines(e, resources, out);
  out.push("END:VEVENT");
  for (const rid of Object.keys(e.ov ?? {}).sort(cmp)) {
    const o = (e.ov as Record<string, Override>)[rid] as Override;
    out.push("BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${stamp}`);
    out.push(timeProp("RECURRENCE-ID", rid, `${o.range ? ";RANGE=THISANDFUTURE" : ""}${xpOf(o.xp, "RECURRENCE-ID")}`));
    instanceLines(o, out);
    detailLines(o, resources, out);
    out.push("END:VEVENT");
  }
  return out;
}

function eventZones(e: Event, zones: ZoneUse, fallbackYear: number) {
  const visit = (f: Fields) => {
    useTime(f.start, zones);
    useTime(f.end, zones);
    useRaw(f.x, zones, Number(f.start.slice(0, 4)) || fallbackYear);
  };
  visit(e);
  if (e.rrule?.until) useTime(e.rrule.until, zones);
  for (const r of e.rdate ?? []) {
    if (typeof r === "string") useTime(r, zones);
    else {
      useTime(r.start, zones);
      if ("end" in r) useTime(r.end, zones);
    }
  }
  for (const x of e.exdate ?? []) useTime(x, zones);
  for (const [rid, o] of Object.entries(e.ov ?? {})) {
    useTime(rid, zones);
    visit(o);
  }
}

const WEEK = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
/** Anchor date for AVAILABLE: the first day on or after the availability start (or 2000-01-03) whose weekday is listed. */
function anchorDay(a: Availability, days: readonly string[]): number {
  let base = daysFromCivil(2000, 1, 3);
  if (a.start) base = daysFromCivil(Number(a.start.slice(0, 4)), Number(a.start.slice(4, 6)), Number(a.start.slice(6, 8)));
  for (let d = base; d < base + 7; d++) if (days.includes(WEEK[weekday(d)] as string)) return d;
  return base;
}

export function availabilityLines(owner: string, a: Availability, stamp: string): string[] {
  const uid = `chiselkit-availability:${owner}`;
  const out = ["BEGIN:VAVAILABILITY", `UID:${uid}`, `DTSTAMP:${stamp}`];
  out.push(CalAddress.safeParse(owner).success ? `ORGANIZER:${owner}` : `X-CHISELKIT-OWNER:${owner}`);
  if (a.start) out.push(timeProp("DTSTART", a.start));
  if (a.end) out.push(timeProp("DTEND", a.end));
  if (!a.windows.length && !a.start?.endsWith(`@${a.zone}`)) out.push(`X-CHISELKIT-ZONE:${a.zone}`);
  a.windows.forEach((w, i) => {
    const day = anchorDay(a, w.days);
    const endDay = w.to === "2400" ? day + 1 : day;
    const to = w.to === "2400" ? "0000" : w.to;
    out.push("BEGIN:AVAILABLE", `UID:${uid}#${i + 1}`, `DTSTAMP:${stamp}`);
    out.push(`DTSTART;TZID=${a.zone}:${fmtDay(day)}T${w.from}00`, `DTEND;TZID=${a.zone}:${fmtDay(endDay)}T${to}00`);
    out.push(`RRULE:FREQ=WEEKLY;BYDAY=${w.days.join(",")}`, "END:AVAILABLE");
  });
  out.push("END:VAVAILABILITY");
  return out;
}

function availabilityZones(a: Availability, zones: ZoneUse) {
  useTime(a.start, zones);
  useTime(a.end, zones);
  if (!a.windows.length) return;
  const year = a.start ? Number(a.start.slice(0, 4)) : 2000;
  zones.set(a.zone, Math.min(zones.get(a.zone) ?? Infinity, year));
}

const render = (lines: readonly string[]) => lines.map(foldLine).join("\r\n") + "\r\n";

/**
 * Export a calendar (or the whole state) as iCalendar text. Deterministic: VTIMEZONEs by TZID, then
 * VEVENTs by UID (each master followed by its overrides by RECURRENCE-ID), then VAVAILABILITY by
 * owner, then preserved calendar-level components; properties in a fixed order with preserved raw
 * lines last; lines folded at 75 octets; DTSTAMP from the injected clock; a VTIMEZONE generated from
 * the pinned tzdb for every zone used. Large calendars are paged by UID with `after`/`next`.
 */
export function exportIcs(state: State, opts: ExportOptions): Outcome<Exported> {
  if (opts.cal !== undefined && !state.cals[opts.cal]) return failure("UnknownCalendar", `no calendar ${opts.cal}`, { cal: opts.cal });
  if (!Number.isFinite(opts.clockMs)) return failure("InvalidEdit", "exportIcs needs the host clock (clockMs) for DTSTAMP");
  const stamp = fmtUtc(Math.floor(opts.clockMs / 1000));
  const clockYear = civilFromSeconds(Math.floor(opts.clockMs / 1000)).year;
  const maxBytes = opts.maxBytes ?? LIMITS.maxIcsBytes;
  const first = opts.after === undefined;

  const calIds = opts.cal !== undefined ? [opts.cal] : Object.keys(state.cals).sort(cmp);
  const calProps: string[] = [];
  const calComps: string[] = [];
  const zones: ZoneUse = new Map();
  if (first) {
    const seen = new Set<string>();
    for (const id of calIds) {
      for (const unit of rawUnits(state.cals[id]?.x ?? [])) {
        const key = unit.join("\n");
        if (seen.has(key)) continue;
        seen.add(key);
        (/^BEGIN:/i.test(unit[0] as string) ? calComps : calProps).push(...unit);
      }
    }
    useRaw(calProps, zones, clockYear);
    useRaw(calComps, zones, clockYear);
    for (const owner of Object.keys(state.avail).sort(cmp)) {
      const a = state.avail[owner] as Availability;
      availabilityZones(a, zones);
    }
  }
  const availText = first
    ? Object.keys(state.avail)
        .sort(cmp)
        .map((owner) => render(availabilityLines(owner, state.avail[owner] as Availability, stamp)))
        .join("")
    : "";
  const header = render(["BEGIN:VCALENDAR", "VERSION:2.0", `PRODID:-//ChiselKit//chiselkit-calendar ${ENGINE.package}//EN`, "CALSCALE:GREGORIAN", ...calProps]);
  const footer = render([...calComps, "END:VCALENDAR"]);
  const fixed = utf8Length(header) + utf8Length(availText) + utf8Length(footer);

  const vtzCache = new Map<string, string>();
  const vtz = (zone: string, year: number) => {
    const key = `${zone}|${year}`;
    let text = vtzCache.get(key);
    if (text === undefined) {
      text = render(vtimezoneLines(zone, year - 1, Math.max(year, clockYear) + 10));
      vtzCache.set(key, text);
    }
    return text;
  };
  const vtzBytes = (use: ZoneUse) => {
    let n = 0;
    for (const [z, y] of use) n += utf8Length(vtz(z, y));
    return n;
  };

  const uids = Object.keys(state.events)
    .filter((uid) => (opts.cal === undefined || state.events[uid]?.cal === opts.cal) && (opts.after === undefined || uid > opts.after))
    .sort(cmp);
  const blocks: string[] = [];
  let bodyBytes = 0;
  let next: string | null = null;
  for (const uid of uids) {
    const e = state.events[uid] as Event;
    const text = render(eventLines(uid, e, stamp, state.res));
    const size = utf8Length(text);
    const trial: ZoneUse = new Map(zones);
    eventZones(e, trial, clockYear);
    if (blocks.length && fixed + vtzBytes(trial) + bodyBytes + size > maxBytes) {
      next = uids[blocks.length - 1] as string;
      break;
    }
    for (const [z, y] of trial) zones.set(z, y);
    blocks.push(text);
    bodyBytes += size;
  }
  const zoneText = [...zones.keys()].sort(cmp).map((z) => vtz(z, zones.get(z) as number)).join("");
  const ics = header + zoneText + blocks.join("") + availText + footer;
  return { ok: true, value: { ics, bytes: utf8Length(ics), events: blocks.length, next } };
}

