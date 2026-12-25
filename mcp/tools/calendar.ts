// The calendar tools: thin wrappers over the Brain methods and the kit-owned reads, with the contract's
// input schemas (contract/source.ts METHODS) plus the calendar artifact id. Every answer is the contract's
// outcome envelope, unchanged.
import { z } from "zod";
import type { Json } from "@chiselkit/brain";
import { CalendarContext, METHODS } from "../../contract/source.ts";
import { calendarClient, readCalendarAcross, readCalendarAt, type BusySource } from "../../src/brain.ts";
import { emptyState } from "../../src/kit.ts";
import { Calendar, Edit, Id, ZoneName } from "../../src/schema.ts";
import { LIMITS } from "../../src/limits.ts";
import { tool, type Host, type Outcome, type Tool } from "../registry.ts";

/** A calendar artifact id (Brain's artifact): the name an agent picks at create and passes to every tool. */
export const CalendarId = CalendarContext.shape.artifact.describe("Calendar id, as given to create_calendar");
const calendar = { calendar: CalendarId };
const input = (name: keyof typeof METHODS) => METHODS[name].input as z.ZodObject;
/** METHODS types its inputs as z.ZodType; the fields are typed loosely here and validated by the schema. */
type Loose = z.ZodObject<{ calendar: typeof CalendarId } & { [key: string]: z.ZodType<any> }>;
const withCalendar = (name: keyof typeof METHODS) => input(name).extend(calendar).strict() as unknown as Loose;
const writeFields = (name: "apply" | "revertTo") => {
  const s = input(name).shape;
  return { requestId: s.requestId!.describe("A new positive integer per distinct write; a retry with the same requestId returns the first receipt"), baseTx: s.baseTx!.describe("Refuse with Conflict unless this is still the head tx"), diffLimit: s.diffLimit! };
};

const asJson = (value: unknown) => value as { [key: string]: Json };
const without = <T extends Record<string, unknown>>(value: T, ...keys: string[]) => Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k)));

const ImportIcsEdit = (Edit.options as unknown as z.ZodObject[]).find((o) => (o.shape.op as z.ZodLiteral).value === "importIcs")!;
const Source = z.object({ calendar: CalendarId, at: input("read").shape.at! }).strict();
const sources = { sources: z.array(Source).max(LIMITS.maxBusySources).exactOptional().describe("Other calendars whose busy time counts, each at an optional tx") };

async function read(host: Host, name: "expand" | "freeBusy" | "findSlots" | "exportIcs", q: { [key: string]: any }): Promise<Outcome> {
  const query = { ...asJson(without(q, "calendar", "sources")), read: name };
  const ctx = host.context(q.calendar);
  if (name !== "freeBusy" && name !== "findSlots") return readCalendarAt(host.brain, ctx, query);
  const list: BusySource[] = ((q.sources ?? []) as { calendar: string; at?: string }[]).map((s) => (s.at === undefined ? { ctx: host.context(s.calendar) } : { ctx: host.context(s.calendar), at: s.at }));
  if (list.length > 0) return readCalendarAcross(host.brain, ctx, query, list);
  const r = await readCalendarAt(host.brain, ctx, query);
  return r.ok ? { ok: true, value: { ...r.value, sources: [] } } : r;
}

export const calendarTools: Tool[] = [
  tool({
    name: "create_calendar",
    title: "Create a calendar",
    description: "Create an empty calendar (a durable artifact with history and undo) in a home time zone, optionally with its first sub-calendars. Events need a sub-calendar: add one here or with an addCalendar edit.",
    input: z.object({ ...calendar, zone: ZoneName.describe("IANA zone, e.g. America/Chicago"), cals: z.record(Id, Calendar).exactOptional().describe("Sub-calendars by id, e.g. { team: { name: \"Team\" } }") }).strict(),
    readOnly: false,
    run: (q, host) => calendarClient(host.brain).create(host.context(q.calendar), { state: asJson({ ...emptyState(q.zone), cals: q.cals ?? {} }) }),
  }),
  tool({
    name: "head",
    title: "Head revision",
    description: "The calendar's current tx, digest and engine release.",
    input: withCalendar("head"),
    readOnly: true,
    run: (q, host) => host.brain.head(host.context(q.calendar)),
  }),
  tool({
    name: "apply_edits",
    title: "Apply edits",
    description: "Apply semantic edits (createEvent, updateEvent, moveInstance, cancelInstance, deleteEvent, setRecurrence, setAvailability, addCalendar, addResource, importIcs, ...) as one all-or-nothing transaction. Returns the exact changes and the inverse edits. Times are CalTime text: YYYYMMDD, YYYYMMDDTHHMMSSZ or YYYYMMDDTHHMMSS@Zone.",
    input: z.object({ ...calendar, ...writeFields("apply"), edits: input("apply").shape.edits! }).strict(),
    readOnly: false,
    refusal: "InvalidEdit",
    run: (q, host) => host.brain.apply(host.context(q.calendar), asJson(without(q, "calendar")) as never),
  }),
  tool({
    name: "import_ics",
    title: "Import .ics",
    description: `Import iCalendar text (at most ${LIMITS.maxIcsBytes} bytes) into a sub-calendar as one transaction. mode merge (default) adds and updates by UID; replace also removes the sub-calendar's events missing from the file. The change set reports zones, dropped lines and generated UIDs.`,
    input: z.object({ ...calendar, ...writeFields("apply"), cal: Id.describe("Sub-calendar id; it must exist"), ics: ImportIcsEdit.shape.ics!, mode: ImportIcsEdit.shape.mode! }).strict(),
    readOnly: false,
    refusal: "InvalidEdit",
    run: (q, host) =>
      host.brain.apply(host.context(q.calendar), asJson({ ...without(q, "calendar", "cal", "ics", "mode"), edits: [{ op: "importIcs", cal: q.cal, ics: q.ics, ...(q.mode === undefined ? {} : { mode: q.mode }) }] }) as never),
  }),
  tool({
    name: "export_ics",
    title: "Export .ics",
    description: "One page of iCalendar text, by UID. For the next page pass the returned tx as at and next as after; next is null on the last page. DTSTAMP is the clock of the tx read unless clockMs is given.",
    input: withCalendar("exportIcs"),
    readOnly: true,
    refusal: "InvalidQuery",
    run: (q, host) => read(host, "exportIcs", q),
  }),
  tool({
    name: "expand",
    title: "Expand instances",
    description: `Event instances in a window [from, to), ordered, with provenance (single, rrule n, rdate, override). Window bounds are CalTime text or epoch seconds; dates and floating times use evalZone (default: the calendar zone). At most ${LIMITS.maxInstancesPerQuery} instances.`,
    input: withCalendar("expand"),
    readOnly: true,
    refusal: "InvalidQuery",
    run: (q, host) => read(host, "expand", q),
  }),
  tool({
    name: "free_busy",
    title: "Free/busy",
    description: `Busy (BUSY, BUSY-TENTATIVE) and unavailable intervals per participant address (mailto:...) or resource id, at most ${LIMITS.maxFreeBusyDays} days and ${LIMITS.maxQueryParticipants} participants.`,
    input: input("freeBusy").omit({ sources: true }).extend({ ...calendar, ...sources }).strict() as unknown as Loose,
    readOnly: true,
    refusal: "InvalidQuery",
    run: (q, host) => read(host, "freeBusy", q),
  }),
  tool({
    name: "find_slots",
    title: "Find meeting slots",
    description: `Ranked meeting times in a window (at most ${LIMITS.maxSlotWindowDays} days) where required participants are free and available and each resource (or one of an anyOf pool) is free. Optional participants, buffers, earliest/latest and preferred ranges shape the ranking. duration is an RFC 5545 duration, e.g. PT30M.`,
    input: input("findSlots").omit({ sources: true }).extend({ ...calendar, ...sources }).strict() as unknown as Loose,
    readOnly: true,
    refusal: "InvalidQuery",
    run: (q, host) => read(host, "findSlots", q),
  }),
  tool({
    name: "describe",
    title: "Describe the calendar",
    description: "A compact map of the calendar for agents (zone, counts, sub-calendars, resources, participants, availability, events) in at most budget bytes of JSON, e.g. 8000.",
    input: withCalendar("describe"),
    readOnly: true,
    run: (q, host) => host.brain.describe(host.context(q.calendar), { budget: q.budget }),
  }),
  tool({
    name: "trace_instance",
    title: "Trace an instance",
    description: "Why an instance exists (dtstart, rrule n, rdate, override) or why it does not (exdate, nonexistentLocalTime in a DST gap, notGenerated). query.recurrenceId is the instance's original start as CalTime.",
    input: withCalendar("traceInstance"),
    readOnly: true,
    run: (q, host) => host.brain.trace(host.context(q.calendar), { query: asJson(q.query) }),
  }),
  tool({
    name: "verify_integrity",
    title: "Verify integrity",
    description: "Check domain invariants: dangling references, unknown zones, type mismatches and resource double bookings.",
    input: withCalendar("verifyIntegrity"),
    readOnly: true,
    run: (q, host) => host.brain.verifyIntegrity(host.context(q.calendar)),
  }),
  tool({
    name: "changes_since",
    title: "Changes since a tx",
    description: "Every change set after tx (exact event, calendar, resource and availability changes), or ChangesUnavailable when the history cannot answer; then reread instead.",
    input: withCalendar("changesSince"),
    readOnly: true,
    run: (q, host) => host.brain.changesSince(host.context(q.calendar), { tx: q.tx }),
  }),
  tool({
    name: "revert_to",
    title: "Revert to a tx",
    description: "Undo: one new transaction whose state equals the calendar at tx. History is kept, so a revert can itself be reverted.",
    input: z.object({ ...calendar, ...writeFields("revertTo"), tx: input("revertTo").shape.tx! }).strict(),
    readOnly: false,
    run: (q, host) => host.brain.revertTo(host.context(q.calendar), asJson(without(q, "calendar")) as never),
  }),
  tool({
    name: "fork",
    title: "Fork for a what-if",
    description: "Copy the calendar at a tx (default head) to a new calendar id, to try edits without touching the original.",
    input: z.object({ ...calendar, requestId: input("fork").shape.requestId!, at: input("fork").shape.at!, target: CalendarId.describe("The new calendar id") }).strict(),
    readOnly: false,
    run: (q, host) => host.brain.fork(host.context(q.calendar), { requestId: q.requestId, ...(q.at === undefined ? {} : { at: q.at }), target: host.context(q.target) }),
  }),
];
