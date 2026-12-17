import { canonicalBytes, utf8Length } from "../canonical.ts";
import { failure, type Failure, type Outcome } from "../errors.ts";
import { LIMITS } from "../limits.ts";
import {
  Availability as AvailabilitySchema,
  CalAddress,
  Event as EventSchema,
  Rrule as RruleSchema,
  type Attendee,
  type Availability,
  type CalTime,
  type Event,
  type Override,
  type RdateValue,
  type Resource,
  type Rrule,
  type State,
} from "../schema.ts";
import { SECONDS_PER_DAY, civilFromSeconds, weekday } from "../time/civil.ts";
import { formatDuration, parseDuration } from "../time/duration.ts";
import { eventEnd, parseTime } from "../time/value.ts";
import { formatParams, parseContent, splitText, unescapeText, type Component, type ContentLine, type Param } from "./content.ts";
import { CustomZone, ianaFromTzid, matchCustomZone, parseLocal, parseVtimezone } from "./vtimezone.ts";

export type ZoneReport = {
  tzid: string;
  /** The IANA zone used, or null when the VTIMEZONE matched none (values fell back to UTC; see I3). */
  zone: string | null;
  method: "name" | "prefix" | "rules" | "utc-fallback";
  /** Years the match covered (rules only). */
  years?: [number, number];
  /** Rules matched in every year in use (rules only); false means matched from the reference year on. */
  exact?: boolean;
};

export type Dropped = { uid?: string; what: string; reason: "rawLineTooLong" | "tooManyRawLines"; length?: number };

export type ImportReport = {
  events: number;
  overrides: number;
  created: string[];
  updated: string[];
  deleted: string[];
  availability: string[];
  zones: ZoneReport[];
  /** Raw lines or components that exceeded the per-event raw guards and were not stored. */
  dropped: Dropped[];
  /** Text values cut to maxTextLength. */
  truncated: { uid: string; prop: string; length: number }[];
  /** RECURRENCE-ID components whose master was not in the file, stored as standalone events. */
  orphans: string[];
  /** UIDs generated for VEVENTs that had none. */
  generatedUids: string[];
};

export type ParsedIcs = {
  events: Record<string, Omit<Event, "cal">>;
  avail: Record<string, Availability>;
  /** Calendar-level raw units (a property line, or a component's lines): VCALENDAR properties, then unmapped components. */
  calendarRaw: string[][];
  report: Omit<ImportReport, "created" | "updated" | "deleted">;
};

export type ParseOptions = {
  /** Evaluation zone for floating values when checking DTEND against DTSTART (the calendar's zone). */
  zone?: string;
  /** Host clock (Brain Inputs.clockMs): its year is the reference year for VTIMEZONE matching. */
  clockMs?: number;
  /** State resources, so that ATTENDEE/RESOURCES lines written for them map back to Event.res. */
  resources?: Record<string, Resource>;
};

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
function fmtLocal(local: number, date = false): string {
  const c = civilFromSeconds(local);
  const d = `${pad(c.year, 4)}${pad(c.month)}${pad(c.day)}`;
  return date ? d : `${d}T${pad(c.hour)}${pad(c.minute)}${pad(c.second)}`;
}
const param = (p: ContentLine, name: string): Param | undefined => p.params.find((x) => x.name === name);
const paramValue = (p: ContentLine, name: string): string | undefined => param(p, name)?.values[0];
const prop = (c: Component, name: string): ContentLine | undefined => c.props.find((p) => p.name === name);

function fnv(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
    b ^= b >>> 15;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

function truncate(text: string): string {
  if (text.length <= LIMITS.maxTextLength) return text;
  let cut = LIMITS.maxTextLength;
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut--;
  return text.slice(0, cut);
}

type Ctx = {
  opts: ParseOptions;
  lines: ContentLine[];
  zones: Map<string, ZoneReport & { custom?: CustomZone; unknown?: string }>;
  report: ParsedIcs["report"];
};

// ---------------------------------------------------------------------------------------------
// Zones

/** Every TZID referenced by a time property, with the years of its values and whether a recurring component uses it. */
function zoneUsage(calendars: Component[]): Map<string, { y0: number; y1: number; recurring: boolean; until: number }> {
  const usage = new Map<string, { y0: number; y1: number; recurring: boolean; until: number }>();
  const visit = (c: Component) => {
    if (c.name === "VTIMEZONE") return;
    const rrule = c.props.find((p) => p.name === "RRULE");
    const recurring = rrule !== undefined || c.props.some((p) => p.name === "RDATE" || p.name === "RECURRENCE-ID");
    let until = -Infinity;
    if (rrule) {
      const m = /UNTIL=(\d{4})/i.exec(rrule.value);
      until = m ? Number(m[1]) : Infinity;
    }
    for (const p of c.props) {
      const tzid = paramValue(p, "TZID");
      if (tzid === undefined) continue;
      const key = tzid.trim();
      const u = usage.get(key) ?? { y0: Infinity, y1: -Infinity, recurring: false, until: -Infinity };
      for (const m of p.value.matchAll(/(\d{4})\d{4}T/g)) {
        const y = Number(m[1]);
        u.y0 = Math.min(u.y0, y);
        u.y1 = Math.max(u.y1, y);
      }
      if (recurring) {
        u.recurring = true;
        u.until = Math.max(u.until, until);
      }
      usage.set(key, u);
    }
    for (const sub of c.comps) visit(sub);
  };
  for (const cal of calendars) visit(cal);
  return usage;
}

function resolveZones(calendars: Component[], ctx: Ctx): void {
  const defs = new Map<string, Component>();
  for (const cal of calendars) for (const c of cal.comps) if (c.name === "VTIMEZONE") defs.set((prop(c, "TZID")?.value ?? "").trim(), c);
  const refYearClock = ctx.opts.clockMs !== undefined ? civilFromSeconds(Math.floor(ctx.opts.clockMs / 1000)).year : undefined;
  for (const [tzid, u] of zoneUsage(calendars)) {
    const iana = ianaFromTzid(tzid);
    if (iana) {
      ctx.zones.set(tzid, { tzid, zone: iana.zone, method: iana.method });
      continue;
    }
    const def = defs.get(tzid);
    if (!def) {
      ctx.zones.set(tzid, { tzid, zone: null, method: "utc-fallback", unknown: `TZID ${tzid} is not an IANA zone and the file has no VTIMEZONE for it` });
      continue;
    }
    const custom = parseVtimezone(def);
    if (typeof custom === "string") {
      ctx.zones.set(tzid, { tzid, zone: null, method: "utc-fallback", unknown: `VTIMEZONE ${tzid}: ${custom}` });
      continue;
    }
    const y0 = Number.isFinite(u.y0) ? u.y0 : (refYearClock ?? 2000);
    let y1 = Number.isFinite(u.y1) ? u.y1 : y0;
    const ref = refYearClock ?? y1;
    if (u.recurring) y1 = Math.max(y1, Number.isFinite(u.until) ? u.until : Math.max(y1 + 1, ref + 1));
    const match = matchCustomZone(custom, y0, y1, ref);
    if (match) ctx.zones.set(tzid, { tzid, zone: match.zone, method: "rules", years: [y0, y1], exact: match.exact });
    else ctx.zones.set(tzid, { tzid, zone: null, method: "utc-fallback", years: [y0, y1], custom });
  }
}

// ---------------------------------------------------------------------------------------------
// Values

type Where = { uid?: string; prop: string; line: number };

function timeFailure(code: "InvalidTime" | "InvalidZone", message: string, where: Where, extra: Record<string, unknown> = {}): Failure {
  return failure(code, `line ${where.line}: ${message}`, { ...(where.uid !== undefined ? { uid: where.uid } : {}), prop: where.prop, line: where.line, ...extra });
}

/** One DATE / DATE-TIME text to a CalTime. allowUtc permits the UTC fallback for an unmatched VTIMEZONE. */
function timeText(text: string, p: ContentLine, ctx: Ctx, where: Where, allowUtc: boolean, dateParam = false): Outcome<CalTime> {
  const t = parseLocal(text);
  if (!t) return timeFailure("InvalidTime", `${where.prop} value ${text} is not a valid DATE or DATE-TIME`, where, { value: text });
  if (dateParam && !t.date) return timeFailure("InvalidTime", `${where.prop} has VALUE=DATE but ${text} is a DATE-TIME`, where, { value: text });
  if (t.date) return { ok: true, value: fmtLocal(t.local, true) };
  if (t.utc) return { ok: true, value: fmtLocal(t.local) + "Z" };
  const tzid = paramValue(p, "TZID")?.trim();
  if (tzid === undefined) return { ok: true, value: fmtLocal(t.local) };
  const z = ctx.zones.get(tzid);
  if (z?.zone) return { ok: true, value: `${fmtLocal(t.local)}@${z.zone}` };
  if (z?.custom) {
    if (allowUtc) return { ok: true, value: fmtLocal(z.custom.instant(t.local)) + "Z" };
    return timeFailure("InvalidZone", `VTIMEZONE ${tzid} matches no tzdb zone over ${z.years?.[0]}-${z.years?.[1]}, and a recurring event cannot fall back to UTC`, where, { tzid, reason: "unmatched", years: z.years });
  }
  return timeFailure("InvalidZone", z?.unknown ?? `unknown TZID ${tzid}`, where, { tzid, reason: "unknown" });
}

function timeValue(p: ContentLine, ctx: Ctx, uid: string | undefined, allowUtc: boolean): Outcome<CalTime> {
  return timeText(p.value.trim(), p, ctx, { ...(uid !== undefined ? { uid } : {}), prop: p.name, line: p.line }, allowUtc, paramValue(p, "VALUE")?.toUpperCase() === "DATE");
}

function rdateValues(p: ContentLine, ctx: Ctx, uid: string, allowUtc: boolean): Outcome<RdateValue[]> {
  const out: RdateValue[] = [];
  const where = { uid, prop: p.name, line: p.line };
  const isPeriod = paramValue(p, "VALUE")?.toUpperCase() === "PERIOD";
  const isDate = paramValue(p, "VALUE")?.toUpperCase() === "DATE";
  for (const raw of p.value.split(",")) {
    const text = raw.trim();
    if (!text) continue;
    const slash = text.indexOf("/");
    if (slash >= 0 || isPeriod) {
      if (p.name !== "RDATE" || slash < 0) return timeFailure("InvalidTime", `${p.name} value ${text} is not valid here`, where, { value: text });
      const start = timeText(text.slice(0, slash), p, ctx, where, allowUtc);
      if (!start.ok) return start;
      const rest = text.slice(slash + 1);
      if (/^[+-]?P/i.test(rest)) {
        const d = parseDuration(rest.toUpperCase());
        if (!d || d.sign < 0) return timeFailure("InvalidTime", `PERIOD duration ${rest} is not valid`, where, { value: text });
        out.push({ start: start.value, dur: formatDuration(d) });
      } else {
        const end = timeText(rest, p, ctx, where, allowUtc);
        if (!end.ok) return end;
        out.push({ start: start.value, end: end.value });
      }
      continue;
    }
    const v = timeText(text, p, ctx, where, allowUtc, isDate);
    if (!v.ok) return v;
    out.push(v.value);
  }
  return { ok: true, value: out };
}

const RRULE_INTS: Record<string, keyof Rrule> = {
  BYSECOND: "bysecond",
  BYMINUTE: "byminute",
  BYHOUR: "byhour",
  BYMONTHDAY: "bymonthday",
  BYYEARDAY: "byyearday",
  BYWEEKNO: "byweekno",
  BYMONTH: "bymonth",
  BYSETPOS: "bysetpos",
};

function rruleValue(p: ContentLine, start: CalTime, uid: string): Outcome<Rrule> {
  const bad = (message: string, extra: Record<string, unknown> = {}) =>
    failure("InvalidRecurrence", `line ${p.line}: ${message}`, { uid, line: p.line, rrule: p.value, ...extra });
  const rule: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const part of p.value.trim().split(";")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq < 0) return bad(`RRULE part ${part} has no value`);
    const key = part.slice(0, eq).toUpperCase();
    const val = part.slice(eq + 1).trim();
    if (seen.has(key)) return bad(`RRULE repeats ${key}`);
    seen.add(key);
    const int = (s: string) => (/^[+-]?\d+$/.test(s) ? Number(s) : NaN);
    if (key === "FREQ") rule.freq = val.toUpperCase();
    else if (key === "INTERVAL") rule.interval = int(val);
    else if (key === "COUNT") rule.count = int(val);
    else if (key === "WKST") rule.wkst = val.toUpperCase();
    else if (key === "BYDAY") rule.byday = val.toUpperCase().split(",").map((s) => s.replace(/^\+/, ""));
    else if (key in RRULE_INTS) rule[RRULE_INTS[key] as string] = val.split(",").map(int);
    else if (key === "UNTIL") {
      const t = parseLocal(val);
      if (!t) return bad(`UNTIL ${val} is not a DATE or DATE-TIME`);
      const zone = start.includes("@") ? start.slice(start.indexOf("@")) : "";
      rule.until = t.date ? fmtLocal(t.local, true) : t.utc ? fmtLocal(t.local) + "Z" : fmtLocal(t.local) + zone;
    } else return bad(`unsupported RRULE part ${key}`, { reason: key === "RSCALE" || key === "SKIP" ? "rscale" : "unknownPart" });
  }
  const parsed = RruleSchema.safeParse(rule);
  if (!parsed.success) return bad(`invalid RRULE: ${parsed.error.issues[0]?.message ?? ""}`, { issues: parsed.error.issues.slice(0, 4).map((i) => `${i.path.join(".")}: ${i.message}`) });
  return { ok: true, value: parsed.data };
}

// ---------------------------------------------------------------------------------------------
// Raw lines

/** The raw text of a line, with a TZID parameter rewritten to the IANA zone it maps to. */
function rawText(p: ContentLine, ctx: Ctx): string {
  const tz = param(p, "TZID");
  if (!tz || tz.values.length !== 1) return p.text;
  const z = ctx.zones.get((tz.values[0] as string).trim());
  if (!z?.zone || z.zone === tz.values[0]) return p.text;
  const params = p.params.map((x) => (x === tz ? { name: "TZID", values: [z.zone as string] } : x));
  const name = p.text.slice(0, p.text.search(/[;:]/));
  return `${name}${params.length ? ";" + formatParams(params) : ""}:${p.value}`;
}

/** Raw lines for a component subtree (BEGIN..END), TZIDs rewritten. */
function rawComponent(c: Component, ctx: Ctx): string[] {
  const out: string[] = [];
  for (let i = c.first; i <= c.last && i < ctx.lines.length; i++) out.push(rawText(ctx.lines[i] as ContentLine, ctx));
  if (c.last >= ctx.lines.length) out.push(`END:${c.name}`);
  return out;
}

/** Split stored raw lines back into units: one property line, or BEGIN..END of a component. */
export function rawUnits(lines: readonly string[]): string[][] {
  const out: string[][] = [];
  let depth = 0;
  for (const line of lines) {
    const up = line.slice(0, 6).toUpperCase();
    if (depth === 0) out.push([line]);
    else (out[out.length - 1] as string[]).push(line);
    if (up.startsWith("BEGIN:")) depth++;
    else if (up.startsWith("END:") && depth > 0) depth--;
  }
  return out;
}

/** Fill raw units (a property line or a whole component) within the per-event guards; report what does not fit. */
function fillRaw(units: string[][], uid: string | undefined, ctx: Ctx): string[] {
  return fillUnits(units, uid, ctx).flat();
}

function fillUnits(units: string[][], uid: string | undefined, ctx: Ctx): string[][] {
  const out: string[][] = [];
  let lines = 0;
  for (const unit of units) {
    const long = unit.find((l) => l.length > LIMITS.maxRawLength);
    const what = unit.length > 1 ? (unit[0] as string).slice(0, 40) : (unit[0] as string).slice(0, (unit[0] as string).search(/[;:]|$/));
    if (long !== undefined) {
      ctx.report.dropped.push({ ...(uid !== undefined ? { uid } : {}), what, reason: "rawLineTooLong", length: long.length });
      continue;
    }
    if (lines + unit.length > LIMITS.maxRawPerEvent) {
      ctx.report.dropped.push({ ...(uid !== undefined ? { uid } : {}), what, reason: "tooManyRawLines" });
      continue;
    }
    lines += unit.length;
    out.push(unit);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// VEVENT

const ENUM_STATUS = new Set(["TENTATIVE", "CONFIRMED", "CANCELLED"]);
const ENUM_TRANSP = new Set(["OPAQUE", "TRANSPARENT"]);
const ROLE = new Set(["CHAIR", "REQ-PARTICIPANT", "OPT-PARTICIPANT", "NON-PARTICIPANT"]);
const PARTSTAT = new Set(["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE", "DELEGATED"]);
const CUTYPE = new Set(["INDIVIDUAL", "GROUP", "RESOURCE", "ROOM", "UNKNOWN"]);
const isAddress = (v: string) => v.length <= LIMITS.maxIdLength && CalAddress.safeParse(v).success;

function attendee(p: ContentLine): Attendee | undefined {
  const addr = p.value.trim();
  if (!isAddress(addr)) return undefined;
  const a: Attendee = { addr };
  const rest: Param[] = [];
  for (const x of p.params) {
    const v = x.values.length === 1 ? (x.values[0] as string) : undefined;
    const up = v?.toUpperCase();
    if (x.name === "CN" && v !== undefined && a.cn === undefined && v.length <= LIMITS.maxTextLength) a.cn = v;
    else if (x.name === "ROLE" && up && ROLE.has(up) && a.role === undefined) a.role = up as Attendee["role"] & string;
    else if (x.name === "PARTSTAT" && up && PARTSTAT.has(up) && a.ps === undefined) a.ps = up as Attendee["ps"] & string;
    else if (x.name === "CUTYPE" && up && CUTYPE.has(up) && a.cutype === undefined) a.cutype = up as Attendee["cutype"] & string;
    else if (x.name === "RSVP" && (up === "TRUE" || up === "FALSE") && a.rsvp === undefined) a.rsvp = up === "TRUE";
    else rest.push(x);
  }
  if (rest.length) {
    const x = formatParams(rest);
    if (x.length > LIMITS.maxRawLength) return undefined;
    a.x = x;
  }
  return a;
}

/** Map an ATTENDEE written by the exporter for a state resource back to its id. */
function resourceId(p: ContentLine, resources: Record<string, Resource> | undefined): string | undefined {
  if (!resources) return undefined;
  const addr = p.value.trim().toLowerCase();
  const names = p.params.map((x) => x.name).sort().join(";");
  if (names !== "CN;CUTYPE;ROLE") return undefined;
  for (const [id, r] of Object.entries(resources)) {
    if (!r.addr || r.addr.toLowerCase() !== addr) continue;
    const kind = r.kind === "room" ? "ROOM" : "RESOURCE";
    if (paramValue(p, "CUTYPE") === kind && paramValue(p, "ROLE") === "NON-PARTICIPANT" && paramValue(p, "CN") === r.name) return id;
  }
  return undefined;
}

function resourceNames(p: ContentLine, resources: Record<string, Resource> | undefined): string[] | undefined {
  if (!resources || p.params.length) return undefined;
  const ids: string[] = [];
  for (const name of splitText(p.value)) {
    const hits = Object.entries(resources).filter(([, r]) => !r.addr && r.name === name);
    if (hits.length !== 1) return undefined;
    ids.push((hits[0] as [string, Resource])[0]);
  }
  return ids;
}

type Instance = Omit<Event, "cal">;

/**
 * Map one VEVENT to typed fields plus raw lines. master=false builds an override (RRULE, RDATE and
 * EXDATE stay raw there). allowUtc lets an unmatched VTIMEZONE fall back to UTC (non-recurring only).
 */
function buildInstance(c: Component, uid: string, master: boolean, allowUtc: boolean, ctx: Ctx): Outcome<{ ev: Instance; rid?: ContentLine }> {
  const ev: Partial<Instance> = {};
  const xp: Record<string, string> = {};
  const units: string[][] = [];
  let rid: ContentLine | undefined;
  let rrule: ContentLine | undefined;
  const rdates: ContentLine[] = [];
  const exdates: ContentLine[] = [];
  const seen = new Set<string>();
  const once = (p: ContentLine) => {
    if (seen.has(p.name)) return false;
    seen.add(p.name);
    return true;
  };
  const extra = (p: ContentLine, consumed: string[]) => {
    const rest = p.params.filter((x) => !consumed.includes(x.name));
    if (!rest.length) return;
    const text = formatParams(rest);
    if (xp[p.name] === undefined && text.length <= LIMITS.maxRawLength) xp[p.name] = text;
  };
  const text = (p: ContentLine, field: "title" | "loc" | "desc") => {
    const v = unescapeText(p.value);
    const t = truncate(v);
    if (t.length !== v.length) ctx.report.truncated.push({ uid, prop: p.name, length: v.length });
    ev[field] = t;
    extra(p, ["VALUE"]);
  };
  for (const p of c.props) {
    switch (p.name) {
      case "UID":
        if (once(p)) continue;
        break;
      case "DTSTAMP":
        continue;
      case "DTSTART":
      case "DTEND": {
        if (!once(p)) return failure("IcsParseError", `line ${p.line}: VEVENT ${uid} has more than one ${p.name}`, { uid, line: p.line });
        const v = timeValue(p, ctx, uid, allowUtc);
        if (!v.ok) return v;
        if (p.name === "DTSTART") ev.start = v.value;
        else ev.end = v.value;
        extra(p, ["TZID", "VALUE"]);
        continue;
      }
      case "DURATION": {
        if (!once(p)) return failure("IcsParseError", `line ${p.line}: VEVENT ${uid} has more than one DURATION`, { uid, line: p.line });
        const d = parseDuration(p.value.trim().toUpperCase());
        if (!d) return timeFailure("InvalidTime", `DURATION ${p.value} is not a valid duration`, { uid, prop: p.name, line: p.line });
        ev.dur = formatDuration(d);
        extra(p, ["VALUE"]);
        continue;
      }
      case "RECURRENCE-ID":
        if (!master && once(p)) {
          rid = p;
          continue;
        }
        break;
      case "RRULE":
        if (master) {
          if (rrule) return failure("InvalidRecurrence", `line ${p.line}: VEVENT ${uid} has more than one RRULE`, { uid, line: p.line });
          rrule = p;
          extra(p, ["VALUE"]);
          continue;
        }
        break;
      case "EXRULE":
        if (master) return failure("InvalidRecurrence", `line ${p.line}: EXRULE (deprecated by RFC 5545) is not supported`, { uid, line: p.line, reason: "exrule" });
        break;
      case "RDATE":
      case "EXDATE":
        if (master) {
          (p.name === "RDATE" ? rdates : exdates).push(p);
          continue;
        }
        break;
      case "SUMMARY":
        if (once(p)) {
          text(p, "title");
          continue;
        }
        break;
      case "LOCATION":
        if (once(p)) {
          text(p, "loc");
          continue;
        }
        break;
      case "DESCRIPTION":
        if (once(p)) {
          text(p, "desc");
          continue;
        }
        break;
      case "STATUS":
      case "TRANSP": {
        const v = p.value.trim().toUpperCase();
        if ((p.name === "STATUS" ? ENUM_STATUS : ENUM_TRANSP).has(v) && once(p)) {
          if (p.name === "STATUS") ev.status = v as Event["status"] & string;
          else ev.transp = v as Event["transp"] & string;
          extra(p, ["VALUE"]);
          continue;
        }
        break;
      }
      case "ORGANIZER": {
        const v = p.value.trim();
        if (isAddress(v) && !seen.has(p.name) && p.params.every((x) => x.name !== "VALUE") && formatParams(p.params).length <= LIMITS.maxRawLength) {
          seen.add(p.name);
          ev.org = v;
          extra(p, []);
          continue;
        }
        break;
      }
      case "ATTENDEE": {
        const res = resourceId(p, ctx.opts.resources);
        if (res !== undefined) {
          (ev.res ??= []).push(res);
          continue;
        }
        const a = attendee(p);
        if (a) {
          (ev.att ??= []).push(a);
          continue;
        }
        break;
      }
      case "RESOURCES": {
        const ids = !seen.has("RESOURCES") ? resourceNames(p, ctx.opts.resources) : undefined;
        if (ids) {
          seen.add("RESOURCES");
          (ev.res ??= []).push(...ids);
          continue;
        }
        break;
      }
      case "CATEGORIES": {
        const rest = formatParams(p.params.filter((x) => x.name !== "VALUE"));
        const values = splitText(p.value).map(truncate);
        if ((!seen.has(p.name) || (xp.CATEGORIES ?? "") === rest) && (ev.cat?.length ?? 0) + values.length <= 64 && rest.length <= LIMITS.maxRawLength) {
          seen.add(p.name);
          (ev.cat ??= []).push(...values);
          if (rest) xp.CATEGORIES = rest;
          continue;
        }
        break;
      }
      case "SEQUENCE": {
        const v = p.value.trim();
        if (/^\d{1,9}$/.test(v) && once(p)) {
          ev.seq = Number(v);
          extra(p, ["VALUE"]);
          continue;
        }
        break;
      }
    }
    units.push([rawText(p, ctx)]);
  }
  if (ev.start === undefined) return failure("IcsParseError", `line ${c.line}: VEVENT ${uid} has no DTSTART`, { uid, line: c.line });
  if (ev.end !== undefined && ev.dur !== undefined) return timeFailure("InvalidTime", `VEVENT ${uid} has both DTEND and DURATION`, { uid, prop: "DTEND", line: c.line });
  const start = parseTime(ev.start);
  if (!start.ok) return { ...start, details: { ...start.details, uid } };
  const end = ev.end === undefined ? undefined : parseTime(ev.end);
  if (end && !end.ok) return { ...end, details: { ...end.details, uid } };
  const span = eventEnd(start.value, { ...(end ? { end: end.value } : {}), ...(ev.dur ? { duration: parseDuration(ev.dur) as NonNullable<ReturnType<typeof parseDuration>> } : {}) }, ctx.opts.zone ? { zone: ctx.opts.zone } : {});
  if (!span.ok) return { ...span, message: `VEVENT ${uid}: ${span.message}`, details: { ...span.details, uid } };
  if (rrule) {
    const r = rruleValue(rrule, ev.start, uid);
    if (!r.ok) return r;
    ev.rrule = r.value;
  }
  for (const [list, field] of [[rdates, "rdate"], [exdates, "exdate"]] as const) {
    for (const p of list) {
      const v = rdateValues(p, ctx, uid, allowUtc);
      if (!v.ok) return v;
      if (field === "rdate") (ev.rdate ??= []).push(...v.value);
      else (ev.exdate ??= []).push(...(v.value as CalTime[]));
      extra(p, ["TZID", "VALUE"]);
    }
  }
  for (const sub of c.comps) units.push(rawComponent(sub, ctx));
  const x = fillRaw(units, uid, ctx);
  if (x.length) ev.x = x;
  if (Object.keys(xp).length) ev.xp = xp;
  return { ok: true, value: { ev: ev as Instance, ...(rid ? { rid } : {}) } };
}

function eventFailure(uid: string, issues: { path: PropertyKey[]; message: string }[]): Failure {
  const first = issues[0];
  const path = first ? first.path.map(String).join(".") : "";
  const limit = /^(att|rdate|exdate|ov|cat)$/.test(path.split(".")[0] ?? "") && /too (big|many)|<=|at most/i.test(first?.message ?? "");
  if (limit) return failure("CalendarTooLarge", `VEVENT ${uid}: ${path} exceeds its per-event limit`, { uid, limit: path.split(".")[0], issues: issues.slice(0, 4).map((i) => `${i.path.map(String).join(".")}: ${i.message}`) });
  return failure("IcsParseError", `VEVENT ${uid} does not fit the calendar schema: ${path} ${first?.message ?? ""}`, { uid, issues: issues.slice(0, 4).map((i) => `${i.path.map(String).join(".")}: ${i.message}`) });
}

// ---------------------------------------------------------------------------------------------
// VAVAILABILITY (RFC 7953) to weekly windows

const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

function availability(c: Component, ctx: Ctx): { owner: string; value: Availability } | undefined {
  let owner: string | undefined;
  let start: CalTime | undefined;
  let end: CalTime | undefined;
  let declared: string | undefined;
  for (const p of c.props) {
    if (p.name === "X-CHISELKIT-ZONE" && declared === undefined && !p.params.length) {
      declared = ianaFromTzid(p.value)?.zone;
      if (!declared) return undefined;
      continue;
    }
    if (p.name === "UID" || p.name === "DTSTAMP") continue;
    if (p.name === "BUSYTYPE" && p.value.trim().toUpperCase() === "BUSY-UNAVAILABLE" && !p.params.length) continue;
    if ((p.name === "ORGANIZER" || p.name === "X-CHISELKIT-OWNER") && owner === undefined && !p.params.length) {
      owner = p.value.trim();
      continue;
    }
    if ((p.name === "DTSTART" || p.name === "DTEND") && p.params.every((x) => x.name === "TZID" || x.name === "VALUE")) {
      const v = timeValue(p, ctx, undefined, false);
      if (!v.ok) return undefined;
      if (p.name === "DTSTART" && start === undefined) start = v.value;
      else if (p.name === "DTEND" && end === undefined) end = v.value;
      else return undefined;
      continue;
    }
    return undefined;
  }
  if (owner === undefined || !owner || owner.length > LIMITS.maxIdLength) return undefined;
  let zone: string | undefined = declared;
  const windows: Availability["windows"] = [];
  for (const sub of c.comps) {
    if (sub.name !== "AVAILABLE") return undefined;
    let from: { local: number; zone: string } | undefined;
    let to: { local: number; zone: string } | undefined;
    let dur: number | undefined;
    let days: string[] | undefined;
    for (const p of sub.props) {
      if (p.name === "UID" || p.name === "DTSTAMP") continue;
      if (p.name === "DTSTART" || p.name === "DTEND") {
        const tzid = paramValue(p, "TZID")?.trim();
        const z = tzid === undefined ? undefined : ctx.zones.get(tzid)?.zone;
        const t = parseLocal(p.value);
        if (!z || !t || t.date || t.utc || p.params.some((x) => x.name !== "TZID")) return undefined;
        if (p.name === "DTSTART" && !from) from = { local: t.local, zone: z };
        else if (p.name === "DTEND" && !to) to = { local: t.local, zone: z };
        else return undefined;
        continue;
      }
      if (p.name === "DURATION" && dur === undefined && !p.params.length) {
        const d = parseDuration(p.value.trim());
        if (!d || d.sign < 0 || d.weeks) return undefined;
        dur = d.days * SECONDS_PER_DAY + d.seconds;
        continue;
      }
      if (p.name === "RRULE" && days === undefined && !p.params.length) {
        const m = /^FREQ=WEEKLY;BYDAY=((?:SU|MO|TU|WE|TH|FR|SA)(?:,(?:SU|MO|TU|WE|TH|FR|SA))*)$/.exec(p.value.trim().toUpperCase());
        if (!m) return undefined;
        days = (m[1] as string).split(",");
        if (new Set(days).size !== days.length) return undefined;
        continue;
      }
      return undefined;
    }
    if (!from || !days || (to === undefined) === (dur === undefined) || sub.comps.length) return undefined;
    const endLocal = to ? to.local : from.local + (dur as number);
    if (to && to.zone !== from.zone) return undefined;
    if (zone !== undefined && zone !== from.zone) return undefined;
    zone = from.zone;
    const day = Math.floor(from.local / SECONDS_PER_DAY);
    if (!days.includes(WD[weekday(day)] as string)) return undefined;
    const s = from.local - day * SECONDS_PER_DAY;
    const e = endLocal - day * SECONDS_PER_DAY;
    if (s % 60 || e % 60 || e <= s || e > SECONDS_PER_DAY) return undefined;
    const hhmm = (sec: number) => `${pad(Math.floor(sec / 3600))}${pad((sec % 3600) / 60)}`;
    windows.push({ days: days as Availability["windows"][number]["days"], from: hhmm(s), to: hhmm(e) });
  }
  zone ??= start && start.includes("@") ? start.slice(start.indexOf("@") + 1) : ctx.opts.zone;
  if (!zone) return undefined;
  const value: Availability = { zone, windows, ...(start ? { start } : {}), ...(end ? { end } : {}) };
  return AvailabilitySchema.safeParse(value).success ? { owner, value } : undefined;
}

// ---------------------------------------------------------------------------------------------

/**
 * Parse iCalendar text into calendar-state records. All-or-nothing: the first value that would change
 * meaning (an invalid DTSTART, RRULE, zone, DTEND before DTSTART, ...) refuses the whole file with a
 * typed error naming the UID and line.
 */
export function parseIcs(text: string, opts: ParseOptions = {}): Outcome<ParsedIcs> {
  const parsed = parseContent(text);
  if (!parsed.ok) return parsed;
  const { lines, calendars } = parsed.value;
  const report: ParsedIcs["report"] = { events: 0, overrides: 0, availability: [], zones: [], dropped: [], truncated: [], orphans: [], generatedUids: [] };
  const ctx: Ctx = { opts, lines, zones: new Map(), report };
  resolveZones(calendars, ctx);

  const calUnits: string[][] = [];
  const vevents: Component[] = [];
  const vavail: Component[] = [];
  for (const cal of calendars) {
    for (const p of cal.props) {
      if (p.name === "VERSION" || p.name === "PRODID") continue;
      if (p.name === "CALSCALE") {
        if (p.value.trim().toUpperCase() === "GREGORIAN") continue;
        return failure("IcsParseError", `line ${p.line}: CALSCALE ${p.value} is not supported (Gregorian only)`, { line: p.line, reason: "calscale" });
      }
      calUnits.push([rawText(p, ctx)]);
    }
    for (const c of cal.comps) {
      if (c.name === "VEVENT") vevents.push(c);
      else if (c.name === "VAVAILABILITY") vavail.push(c);
      else if (c.name !== "VTIMEZONE") calUnits.push(rawComponent(c, ctx));
    }
  }

  const groups = new Map<string, { masters: Component[]; overrides: Component[] }>();
  for (const c of vevents) {
    let uid = prop(c, "UID")?.value;
    if (uid === undefined) {
      const body = lines.slice(c.first, c.last + 1).map((l) => l.text).join("\n");
      uid = `chiselkit-${fnv(body)}@generated`;
      report.generatedUids.push(uid);
    }
    if (!uid || uid.length > LIMITS.maxIdLength || /[\x00-\x1f\x7f]/.test(uid)) {
      return failure("IcsParseError", `line ${c.line}: UID must be 1-${LIMITS.maxIdLength} characters without control characters`, { line: c.line, uid: uid.slice(0, 300) });
    }
    const g = groups.get(uid) ?? { masters: [], overrides: [] };
    (prop(c, "RECURRENCE-ID") ? g.overrides : g.masters).push(c);
    groups.set(uid, g);
  }
  const same = (a: Component, b: Component) => {
    const ta = lines.slice(a.first, a.last + 1).map((l) => l.text).join("\n");
    const tb = lines.slice(b.first, b.last + 1).map((l) => l.text).join("\n");
    return ta === tb;
  };

  const events: Record<string, Instance> = {};
  for (const [uid, g] of groups) {
    for (let i = 1; i < g.masters.length; i++) {
      if (!same(g.masters[0] as Component, g.masters[i] as Component)) {
        return failure("DuplicateId", `line ${(g.masters[i] as Component).line}: two different VEVENTs share UID ${uid}`, { uid, line: (g.masters[i] as Component).line });
      }
    }
    const masterComp = g.masters[0];
    const recurring = g.overrides.length > 0 || (masterComp?.props.some((p) => p.name === "RRULE" || p.name === "RDATE" || p.name === "EXDATE") ?? false);
    if (!masterComp) {
      // RECURRENCE-ID without its master: keep the instance as a standalone event with its RECURRENCE-ID raw.
      const [first, ...rest] = g.overrides as [Component, ...Component[]];
      for (const o of rest) if (!same(first, o)) return failure("DuplicateId", `line ${o.line}: UID ${uid} has instances without a master VEVENT`, { uid, line: o.line });
      const built = buildInstance({ ...first, props: first.props.filter((p) => p.name !== "RECURRENCE-ID") }, uid, true, false, ctx);
      if (!built.ok) return built;
      const ridLine = prop(first, "RECURRENCE-ID") as ContentLine;
      const ev = built.value.ev;
      const x = fillRaw([[rawText(ridLine, ctx)], ...(ev.x ? ev.x.map((l) => [l]) : [])], uid, ctx);
      ev.x = x;
      report.orphans.push(uid);
      events[uid] = ev;
      continue;
    }
    const built = buildInstance(masterComp, uid, true, !recurring, ctx);
    if (!built.ok) return built;
    const ev = built.value.ev;
    for (const oc of g.overrides) {
      const o = buildInstance(oc, uid, false, false, ctx);
      if (!o.ok) return o;
      const ridLine = o.value.rid as ContentLine;
      const key = timeValue(ridLine, ctx, uid, false);
      if (!key.ok) return key;
      const ov = o.value.ev as Override;
      const range = paramValue(ridLine, "RANGE")?.toUpperCase();
      if (range === "THISANDFUTURE") ov.range = "THISANDFUTURE";
      else if (range !== undefined) return failure("InvalidRecurrence", `line ${ridLine.line}: RECURRENCE-ID RANGE=${range} is not supported`, { uid, line: ridLine.line, reason: "range" });
      const ridParams = ridLine.params.filter((x) => !["TZID", "VALUE", "RANGE"].includes(x.name));
      if (ridParams.length) ov.xp = { ...ov.xp, "RECURRENCE-ID": formatParams(ridParams) };
      ev.ov ??= {};
      if (ev.ov[key.value]) {
        if (JSON.stringify(ev.ov[key.value]) === JSON.stringify(ov)) continue;
        return failure("DuplicateId", `line ${oc.line}: two different overrides of ${uid} share RECURRENCE-ID ${key.value}`, { uid, line: oc.line, recurrenceId: key.value });
      }
      ev.ov[key.value] = ov;
      report.overrides++;
    }
    events[uid] = ev;
  }
  for (const [uid, ev] of Object.entries(events)) {
    const check = EventSchema.safeParse({ cal: "x", ...ev });
    if (!check.success) return eventFailure(uid, check.error.issues as { path: PropertyKey[]; message: string }[]);
  }
  report.events = Object.keys(events).length;

  const avail: Record<string, Availability> = {};
  for (const c of vavail) {
    const a = availability(c, ctx);
    if (a && !avail[a.owner]) {
      avail[a.owner] = a.value;
      report.availability.push(a.owner);
    } else calUnits.push(rawComponent(c, ctx));
  }
  const calendarRaw = fillUnits(calUnits, undefined, ctx);
  for (const z of ctx.zones.values()) {
    const { custom: _c, unknown: _u, ...rest } = z;
    if (!_u) report.zones.push(rest);
  }
  report.zones.sort((a, b) => (a.tzid < b.tzid ? -1 : a.tzid > b.tzid ? 1 : 0));
  return { ok: true, value: { events, avail, calendarRaw, report } };
}

export type ImportIcsEdit = { cal: string; ics: string; mode?: "merge" | "replace" };
export type Imported = { state: State; report: ImportReport };

/**
 * Apply an importIcs edit to a state, all-or-nothing. merge (default) upserts events by UID;
 * replace first removes the calendar's events. Refuses IcsTooLarge above maxIcsBytes (UTF-8 bytes)
 * and CalendarTooLarge when the result would exceed maxEvents or maxStateBytes. The input state is
 * never modified.
 */
export function importIcs(state: State, edit: ImportIcsEdit, inputs: { clockMs?: number } = {}): Outcome<Imported> {
  const bytes = utf8Length(edit.ics);
  if (bytes > LIMITS.maxIcsBytes) return failure("IcsTooLarge", `the .ics text is ${bytes} bytes; the limit is ${LIMITS.maxIcsBytes}`, { limit: "icsBytes", actual: bytes, max: LIMITS.maxIcsBytes });
  const cal = state.cals[edit.cal];
  if (!cal) return failure("UnknownCalendar", `no calendar ${edit.cal}`, { cal: edit.cal });
  const parsed = parseIcs(edit.ics, { zone: state.zone, resources: state.res, ...(inputs.clockMs !== undefined ? { clockMs: inputs.clockMs } : {}) });
  if (!parsed.ok) return parsed;
  const mode = edit.mode ?? "merge";
  const events: State["events"] = { ...state.events };
  const removed = new Set<string>();
  if (mode === "replace") {
    for (const [uid, ev] of Object.entries(events)) {
      if (ev.cal === edit.cal) {
        delete events[uid];
        removed.add(uid);
      }
    }
  }
  const created: string[] = [];
  const updated: string[] = [];
  for (const [uid, ev] of Object.entries(parsed.value.events)) {
    const existing = events[uid];
    if (existing && existing.cal !== edit.cal) return failure("DuplicateId", `UID ${uid} already belongs to calendar ${existing.cal}`, { uid, cal: existing.cal });
    if (existing || removed.has(uid)) updated.push(uid);
    else created.push(uid);
    removed.delete(uid);
    events[uid] = { cal: edit.cal, ...ev };
  }
  const count = Object.keys(events).length;
  if (count > LIMITS.maxEvents) return failure("CalendarTooLarge", `the import would leave ${count} events; the limit is ${LIMITS.maxEvents}`, { limit: "events", actual: count, max: LIMITS.maxEvents });
  let calX: string[];
  const calDropped: Dropped[] = [];
  if (mode === "replace") calX = parsed.value.calendarRaw.flat();
  else {
    calX = [...(cal.x ?? [])];
    const have = new Set(rawUnits(calX).map((u) => u.join("\n")));
    for (const unit of parsed.value.calendarRaw) {
      if (have.has(unit.join("\n"))) continue;
      if (calX.length + unit.length > LIMITS.maxRawPerEvent) calDropped.push({ what: (unit[0] as string).slice(0, 40), reason: "tooManyRawLines" });
      else calX.push(...unit);
    }
  }
  const { x: _old, ...calRest } = cal;
  const nextCal = calX.length ? { ...calRest, x: calX } : calRest;
  const next: State = {
    ...state,
    cals: { ...state.cals, [edit.cal]: nextCal },
    events,
    avail: { ...state.avail, ...parsed.value.avail },
  };
  const size = canonicalBytes(next);
  if (size > LIMITS.maxStateBytes) return failure("CalendarTooLarge", `the import would make the state ${size} bytes; the limit is ${LIMITS.maxStateBytes}`, { limit: "bytes", actual: size, max: LIMITS.maxStateBytes });
  const deleted = [...removed].sort();
  return { ok: true, value: { state: next, report: { ...parsed.value.report, dropped: [...parsed.value.report.dropped, ...calDropped], created, updated, deleted } } };
}
