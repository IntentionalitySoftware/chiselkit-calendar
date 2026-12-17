import { z } from "zod";
import { STATE_VERSION } from "./engine.ts";
import { LIMITS } from "./limits.ts";

const opt = <T extends z.ZodType>(schema: T) => schema.exactOptional();

/** Opaque identifier for calendars and resources. */
export const Id = z.string().min(1).max(LIMITS.maxIdLength).regex(/^[^\x00-\x1f\x7f]+$/);
/** iCalendar UID (RFC 5545 3.8.4.7); stored verbatim. */
export const Uid = Id;
/** IANA zone name or link from the pinned tzdb; resolved against the compiled table at apply time. */
export const ZoneName = z.string().min(1).max(64).regex(/^[A-Za-z0-9_+\-]+(\/[A-Za-z0-9_+\-]+)*$/);
/** RFC 5545 CAL-ADDRESS, usually "mailto:...". */
export const CalAddress = z.string().min(1).max(LIMITS.maxIdLength).regex(/^[A-Za-z][A-Za-z0-9+.\-]*:\S+$/);
export const Text = z.string().max(LIMITS.maxTextLength);
/** IANA tzdb release name, e.g. "2026f". */
export const TzdbVersion = z.string().regex(/^\d{4}[a-z]+$/);

/**
 * Compact time value:
 * - DATE:                YYYYMMDD
 * - floating DATE-TIME:  YYYYMMDDTHHMMSS
 * - UTC DATE-TIME:       YYYYMMDDTHHMMSSZ
 * - zoned DATE-TIME:     YYYYMMDDTHHMMSS@Area/Location
 */
export const CalTime = z
  .string()
  .regex(/^\d{8}(T\d{6}(Z|@[A-Za-z0-9_+\-]+(\/[A-Za-z0-9_+\-]+)*)?)?$/, "expected YYYYMMDD[THHMMSS[Z|@Zone]]");
/** RFC 5545 DURATION value, e.g. PT1H30M, P1D, P2W. */
export const Duration = z.string().regex(/^[+-]?P(\d+W|(\d+D)?(T(\d+H)?(\d+M)?(\d+S)?)?)$/).refine((s) => !/[PT]$/.test(s));

export const Weekday = z.enum(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
const ints = (min: number, max: number) =>
  z.array(z.number().int().min(min).max(max).refine((n) => n !== 0 || min >= 0, "0 is not allowed")).min(1).max(366);

/** RRULE (RFC 5545 3.3.10), structured. Lower-case rule-part names; absent parts are omitted. */
export const Rrule = z
  .object({
    freq: z.enum(["SECONDLY", "MINUTELY", "HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"]),
    interval: opt(z.number().int().min(1).max(10_000)),
    count: opt(z.number().int().min(1).max(LIMITS.maxCount)),
    until: opt(CalTime),
    bysecond: opt(ints(0, 60)),
    byminute: opt(ints(0, 59)),
    byhour: opt(ints(0, 23)),
    byday: opt(z.array(z.string().regex(/^([+-]?([1-9]|[1-4]\d|5[0-3]))?(MO|TU|WE|TH|FR|SA|SU)$/)).min(1).max(7 * 53)),
    bymonthday: opt(ints(-31, 31)),
    byyearday: opt(ints(-366, 366)),
    byweekno: opt(ints(-53, 53)),
    bymonth: opt(ints(1, 12)),
    bysetpos: opt(ints(-366, 366)),
    wkst: opt(Weekday),
  })
  .strict()
  .refine((r) => r.count === undefined || r.until === undefined, "COUNT and UNTIL are mutually exclusive");

export const Attendee = z
  .object({
    addr: CalAddress,
    cn: opt(Text),
    role: opt(z.enum(["CHAIR", "REQ-PARTICIPANT", "OPT-PARTICIPANT", "NON-PARTICIPANT"])),
    ps: opt(z.enum(["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE", "DELEGATED"])),
    rsvp: opt(z.boolean()),
    cutype: opt(z.enum(["INDIVIDUAL", "GROUP", "RESOURCE", "ROOM", "UNKNOWN"])),
    /** Unrecognised attendee parameters, verbatim (e.g. "X-NUM-GUESTS=0;DELEGATED-TO=..."). */
    x: opt(z.string().max(LIMITS.maxRawLength)),
  })
  .strict();

/** Unknown properties and components (VALARM, X-*, ...) kept as raw unfolded content lines for round-trip. */
export const Raw = z.array(z.string().max(LIMITS.maxRawLength)).max(LIMITS.maxRawPerEvent);

/** RDATE value (RFC 5545 3.8.5.2): a DATE / DATE-TIME, or a PERIOD as start/end or start/duration. */
export const RdateValue = z.union([CalTime, z.object({ start: CalTime, end: CalTime }).strict(), z.object({ start: CalTime, dur: Duration }).strict()]);

/** Unmodelled parameters of typed properties, keyed by property name (e.g. SUMMARY: "LANGUAGE=en-US"), same format as Attendee.x. */
export const PropParams = z.record(z.string().regex(/^[A-Z][A-Z0-9-]{0,63}$/), z.string().max(LIMITS.maxRawLength));

const instanceFields = {
  start: CalTime,
  end: opt(CalTime),
  dur: opt(Duration),
  title: opt(Text),
  loc: opt(Text),
  desc: opt(Text),
  status: opt(z.enum(["TENTATIVE", "CONFIRMED", "CANCELLED"])),
  transp: opt(z.enum(["OPAQUE", "TRANSPARENT"])),
  org: opt(CalAddress),
  att: opt(z.array(Attendee).max(LIMITS.maxAttendees)),
  res: opt(z.array(Id).max(LIMITS.maxAttendees)),
  cat: opt(z.array(Text).max(64)),
  seq: opt(z.number().int().min(0)),
  x: opt(Raw),
  xp: opt(PropParams),
};

/** A RECURRENCE-ID override. Keyed in Event.ov by the original instance start (CalTime). */
export const Override = z
  .object({ ...instanceFields, range: opt(z.literal("THISANDFUTURE")) })
  .strict()
  .refine((o) => o.end === undefined || o.dur === undefined, "DTEND and DURATION are mutually exclusive");

/** A VEVENT series, stored once. Instances are always derived, never materialised. */
export const Event = z
  .object({
    cal: Id,
    ...instanceFields,
    rrule: opt(Rrule),
    rdate: opt(z.array(RdateValue).max(LIMITS.maxRdates)),
    exdate: opt(z.array(CalTime).max(LIMITS.maxRdates)),
    ov: opt(z.record(CalTime, Override)),
  })
  .strict()
  .refine((e) => e.end === undefined || e.dur === undefined, "DTEND and DURATION are mutually exclusive")
  .refine((e) => Object.keys(e.ov ?? {}).length <= LIMITS.maxOverridesPerEvent, "too many overrides");

export const Calendar = z
  .object({ name: Text, owner: opt(CalAddress), color: opt(z.string().max(32)), x: opt(Raw) })
  .strict();

export const Resource = z
  .object({
    name: Text,
    kind: z.enum(["room", "equipment", "other"]),
    capacity: opt(z.number().int().min(0)),
    addr: opt(CalAddress),
  })
  .strict();

const Hhmm = z.string().regex(/^([01]\d|2[0-3])[0-5]\d$|^2400$/);

/** Weekly working hours, shaped after RFC 7953 VAVAILABILITY/AVAILABLE. */
export const Availability = z
  .object({
    zone: ZoneName,
    windows: z.array(z.object({ days: z.array(Weekday).min(1).max(7), from: Hhmm, to: Hhmm }).strict()).max(64),
    start: opt(CalTime),
    end: opt(CalTime),
  })
  .strict();

export const State = z
  .object({
    v: z.literal(STATE_VERSION),
    /** The tzdb release this calendar's instants are placed with. Changed only by the migrate edit (src/engine.ts engineCheck). */
    tzdb: TzdbVersion,
    /** The calendar's own zone. Changed only by setCalendarZone, never by host inputs. */
    zone: ZoneName,
    cals: z.record(Id, Calendar),
    events: z.record(Uid, Event),
    res: z.record(Id, Resource),
    /** Keyed by participant CAL-ADDRESS or resource id. */
    avail: z.record(z.string().min(1).max(LIMITS.maxIdLength), Availability),
  })
  .strict();

const PatchFields = z
  .object({
    start: opt(CalTime),
    end: opt(CalTime.nullable()),
    dur: opt(Duration.nullable()),
    title: opt(Text.nullable()),
    loc: opt(Text.nullable()),
    desc: opt(Text.nullable()),
    status: opt(z.enum(["TENTATIVE", "CONFIRMED", "CANCELLED"]).nullable()),
    transp: opt(z.enum(["OPAQUE", "TRANSPARENT"]).nullable()),
    org: opt(CalAddress.nullable()),
    att: opt(z.array(Attendee).max(LIMITS.maxAttendees).nullable()),
    res: opt(z.array(Id).max(LIMITS.maxAttendees).nullable()),
    cat: opt(z.array(Text).max(64).nullable()),
    x: opt(Raw.nullable()),
    xp: opt(PropParams.nullable()),
  })
  .strict();

/** Field changes for updateEvent. null removes a field; absent leaves it unchanged. */
export const EventPatch = PatchFields;

export const Edit = z.discriminatedUnion("op", [
  z.object({ op: z.literal("addCalendar"), id: Id, calendar: Calendar }).strict(),
  z.object({ op: z.literal("createEvent"), uid: Uid, event: Event }).strict(),
  z
    .object({
      op: z.literal("updateEvent"),
      uid: Uid,
      scope: z.enum(["instance", "thisAndFollowing", "series"]),
      recurrenceId: opt(CalTime),
      patch: EventPatch,
    })
    .strict()
    .refine((e) => (e.scope === "series") === (e.recurrenceId === undefined), "recurrenceId is required unless scope is series"),
  z
    .object({ op: z.literal("moveInstance"), uid: Uid, recurrenceId: CalTime, start: CalTime, end: opt(CalTime) })
    .strict(),
  z.object({ op: z.literal("cancelInstance"), uid: Uid, recurrenceId: CalTime }).strict(),
  z.object({ op: z.literal("deleteEvent"), uid: Uid }).strict(),
  z
    .object({
      op: z.literal("setRecurrence"),
      uid: Uid,
      rrule: Rrule.nullable(),
      rdate: opt(z.array(RdateValue).max(LIMITS.maxRdates)),
      exdate: opt(z.array(CalTime).max(LIMITS.maxRdates)),
    })
    .strict(),
  z.object({ op: z.literal("setAvailability"), owner: z.string().min(1).max(LIMITS.maxIdLength), availability: Availability.nullable() }).strict(),
  z.object({ op: z.literal("addResource"), id: Id, resource: Resource }).strict(),
  z
    .object({
      op: z.literal("importIcs"),
      cal: Id,
      ics: z.string().max(LIMITS.maxIcsBytes),
      mode: opt(z.enum(["merge", "replace"])),
    })
    .strict(),
  z.object({ op: z.literal("setCalendarZone"), zone: ZoneName }).strict(),
  z.object({ op: z.literal("migrate"), tzdb: TzdbVersion }).strict(),
  z
    .object({
      op: z.literal("restore"),
      zone: opt(ZoneName),
      tzdb: opt(TzdbVersion),
      cals: opt(z.record(Id, Calendar.nullable())),
      events: opt(z.record(Uid, Event.nullable())),
      res: opt(z.record(Id, Resource.nullable())),
      avail: opt(z.record(z.string().min(1).max(LIMITS.maxIdLength), Availability.nullable())),
    })
    .strict(),
]);

/** Affected UTC window: instances outside it did not change. to=null means unbounded; a null window (on a change) means re-expand everything. */
export const Window = z.object({ from: CalTime, to: CalTime.nullable() }).strict();

const count = z.number().int().min(0);
const importSummaryFields = {
  cal: Id,
  events: count,
  overrides: count,
  availability: z.array(z.string()),
  zones: z.array(
    z
      .object({
        tzid: z.string(),
        zone: z.string().nullable(),
        method: z.enum(["name", "prefix", "rules", "utc-fallback"]),
        years: opt(z.tuple([z.number().int(), z.number().int()])),
        exact: opt(z.boolean()),
      })
      .strict(),
  ),
  dropped: z.array(z.object({ uid: opt(z.string()), what: z.string(), reason: z.enum(["rawLineTooLong", "tooManyRawLines"]), length: opt(count) }).strict()),
  truncated: z.array(z.object({ uid: z.string(), prop: z.string(), length: count }).strict()),
  orphans: z.array(z.string()),
  generatedUids: z.array(z.string()),
};
/** What an importIcs edit reported (M3 ImportReport without the UID lists, which the event changes already carry). */
export const ImportSummary = z.object(importSummaryFields).strict();

export const Change = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("import"), ...importSummaryFields }).strict(),
  z
    .object({
      kind: z.literal("event"),
      uid: Uid,
      change: z.enum(["created", "updated", "deleted"]),
      after: Event.nullable(),
      window: Window.nullable(),
    })
    .strict(),
  z.object({ kind: z.literal("calendar"), id: Id, change: z.enum(["created", "updated", "deleted"]), after: Calendar.nullable() }).strict(),
  z.object({ kind: z.literal("resource"), id: Id, change: z.enum(["created", "updated", "deleted"]), after: Resource.nullable() }).strict(),
  z
    .object({
      kind: z.literal("availability"),
      owner: z.string(),
      change: z.enum(["created", "updated", "deleted"]),
      after: Availability.nullable(),
    })
    .strict(),
  z.object({ kind: z.literal("zone"), from: ZoneName, to: ZoneName }).strict(),
  /** The migrate edit moved the calendar to another tzdb release; instances in the listed zones (and floating or all-day ones, placed in the calendar zone) may have moved. */
  z.object({ kind: z.literal("engine"), from: TzdbVersion, to: TzdbVersion, zones: z.array(ZoneName) }).strict(),
]);

export type CalTime = z.infer<typeof CalTime>;
export type Rrule = z.infer<typeof Rrule>;
export type RdateValue = z.infer<typeof RdateValue>;
export type Attendee = z.infer<typeof Attendee>;
export type Override = z.infer<typeof Override>;
export type Event = z.infer<typeof Event>;
export type Calendar = z.infer<typeof Calendar>;
export type Resource = z.infer<typeof Resource>;
export type Availability = z.infer<typeof Availability>;
export type State = z.infer<typeof State>;
export type EventPatch = z.infer<typeof EventPatch>;
export type Edit = z.infer<typeof Edit>;
export type Change = z.infer<typeof Change>;
export type ImportSummary = z.infer<typeof ImportSummary>;
/** Inverse edits returned as `previous`; replaying them restores the prior state exactly. */
export type Inverse = Edit[];
