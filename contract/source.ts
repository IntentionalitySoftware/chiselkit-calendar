// The one source of the generated contract (contract/contract.ts and contract/contract.json, written by
// scripts/contract.ts) and of the hosted Worker's method table. Method inputs and outputs are Zod schemas,
// mostly the kit's own (src/schema.ts, src/read.ts); the generator converts them to JSON Schema with Zod's
// toJSONSchema and to TypeScript types. Refinements (COUNT xor UNTIL, DTEND xor DURATION, override limits)
// are not representable in JSON Schema: the engine checks them and refuses with a typed error.
import { z } from "zod";
import { BRAIN_COMMIT, ENGINE } from "../src/engine.ts";
import { ERROR_CODES as KIT_ERROR_CODES } from "../src/errors.ts";
import { CONFLICT_HORIZON_DAYS, TraceQuery } from "../src/inspect.ts";
import { LIMITS as KIT_LIMITS } from "../src/limits.ts";
import { BusinessQuery } from "../src/business.ts";
import { ExternalInterval, FindSlotsQuery, FreeBusyQuery, PreferredRange, ReadQuery, ReadWindow } from "../src/read.ts";
import * as S from "../src/schema.ts";

const opt = <T extends z.ZodType>(schema: T) => schema.exactOptional();

/** Brain LIMITS at the pin (src/common.ts), restated because CI's kit job cannot read the private Brain repo; npm run brain:pin checks every value. */
export const BRAIN_LIMITS = {
  maxRequestBytes: 1_048_576,
  maxDeltaBytes: 4_194_304,
  maxResultBytes: 10_485_760,
  snapshotEvery: 64,
  maxChangesSinceTx: 1000,
  maxChangeItems: 10000,
  contextMaxAgeMs: 30000,
  contextMaxFutureMs: 5000,
} as const;

/**
 * Every published limit: the kit's measured limits (src/limits.ts), the verifyIntegrity horizon, the
 * hosted Worker's input guard and Brain's own (enforced by Brain). maxInputBytes is Brain's journal delta
 * cap: a larger input could never be committed (create carries a whole state of up to maxStateBytes, and
 * a read's 20,000 external intervals are about 1.4 MB), so the Worker refuses it before it reaches an object.
 */
export const LIMITS = { ...KIT_LIMITS, conflictHorizonDays: CONFLICT_HORIZON_DAYS, maxInputBytes: BRAIN_LIMITS.maxDeltaBytes, brain: BRAIN_LIMITS } as const;

// ------------------------------------------------------------------------------------------------ context

const Text = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]*$/);
export const Actor = z.object({ kind: z.enum(["person", "agent", "grant", "visitor", "system"]), id: Text, label: Text }).strict();
/** Brain's CallerContext: the host authenticates the caller and issues a fresh context for every call. */
export const CalendarContext = z
  .object({
    version: z.literal(1),
    issuedAt: z.number().int(),
    organization: Text,
    canvas: Text,
    artifact: Text,
    actor: Actor,
    role: z.enum(["viewer", "participant", "editor", "manager", "system"]),
  })
  .strict();

// ------------------------------------------------------------------------------------------------- values

/** A transaction number as decimal text (Brain's tx). */
export const Tx = z.string().regex(/^(0|[1-9][0-9]*)$/);
export const Revision = z.object({ tx: Tx, digest: z.string().regex(/^[0-9a-f]{64}$/), engine: z.string() }).strict();
export const ChangeSet = z.object({ tx: Tx, edits: z.array(S.Change) }).strict();
const count = z.number().int().min(0);
export const Written = Revision.extend({
  changes: ChangeSet.nullable(),
  previous: z.array(S.Edit).nullable(),
  counts: z.object({ edits: count }).strict(),
  domainCounts: opt(z.record(z.string(), count)),
  truncated: opt(z.literal(true)),
}).strict();
const Write = { requestId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), baseTx: opt(Tx), diffLimit: opt(z.number().int().min(0)) };

const Utc = S.CalTime;
const Span = z.object({ from: Utc, to: Utc }).strict();
export const Instance = z
  .object({
    uid: S.Uid,
    recurrenceId: S.CalTime,
    start: S.CalTime,
    end: S.CalTime,
    from: z.number().int(),
    to: z.number().int(),
    source: z.union([
      z.object({ kind: z.literal("single") }).strict(),
      z.object({ kind: z.literal("rrule"), n: count }).strict(),
      z.object({ kind: z.literal("rdate"), index: count }).strict(),
      z.object({ kind: z.literal("override"), key: S.CalTime }).strict(),
    ]),
    future: opt(S.CalTime),
  })
  .strict();
export const ExpandResult = z.object({ window: Span, count, instances: z.array(Instance) }).strict();
export const FreeBusyResult = z
  .object({
    window: Span,
    zone: S.ZoneName,
    busy: z.array(
      z
        .object({
          who: z.string(),
          kind: z.enum(["participant", "resource"]),
          intervals: z.array(z.object({ from: Utc, to: Utc, type: z.enum(["BUSY", "BUSY-TENTATIVE"]) }).strict()),
          unavailable: z.array(Span),
        })
        .strict(),
    ),
  })
  .strict();
export const FindSlotsResult = z
  .object({
    window: Span,
    zone: S.ZoneName,
    /** Seconds. */
    duration: count,
    /** Seconds. */
    step: count,
    /** Seconds. */
    buffers: z.object({ before: count, after: count }).strict(),
    count,
    matched: count,
    results: z.array(
      z
        .object({
          rank: z.number().int().min(1),
          start: Utc,
          end: Utc,
          local: z.object({ start: S.CalTime, end: S.CalTime }).strict(),
          required: z.array(z.string()),
          optional: z.object({ free: z.array(z.string()), busy: z.array(z.object({ who: z.string(), reason: z.enum(["busy", "tentative", "unavailable"]) }).strict()) }).strict(),
          resources: z.array(z.object({ id: S.Id, pool: z.number().int().min(0).nullable() }).strict()),
          preferred: z.boolean(),
        })
        .strict(),
    ),
    searched: z
      .object({
        candidates: count,
        outsideBounds: count,
        noResource: count,
        blocked: z.array(z.object({ who: z.string(), busy: count, tentative: count, unavailable: count }).strict()),
      })
      .strict(),
  })
  .strict();
/** A business-time instant: in the work calendar's zone, in UTC, and in viewZone when asked. */
const BusinessPoint = z.object({ local: S.CalTime, utc: Utc, view: opt(S.CalTime) }).strict();
const BusinessSpan = z.object({ from: S.CalTime, to: S.CalTime, viewFrom: opt(S.CalTime), viewTo: opt(S.CalTime) }).strict();
/** The answer of one businessTime op (docs/business-days.md). */
export const BusinessTimeResult = z.union([
  z.object({ date: S.CalTime, businessDay: z.boolean(), reason: z.enum(["workday", "holiday", "weekend", "nonWorkingDay"]), holidays: z.array(z.string()), workingSeconds: count }).strict(),
  z.object({ date: S.CalTime, holidaysSkipped: z.array(z.object({ date: S.CalTime, names: z.array(z.string()) }).strict()) }).strict(),
  z.object({ days: z.number().int() }).strict(),
  BusinessPoint,
  z.object({ seconds: z.number().int(), duration: S.Duration }).strict(),
  z.object({ zone: S.ZoneName, spans: z.array(BusinessSpan), closures: z.array(BusinessSpan.extend({ name: opt(z.string()) }).strict()), seconds: count }).strict(),
]);
/** businessTime input: one BusinessQuery op plus an optional tx. */
export const BusinessTimeInput = z.discriminatedUnion(
  "op",
  BusinessQuery.options.map((o) => o.extend({ at: opt(Tx) }).strict()) as unknown as [z.ZodObject, ...z.ZodObject[]],
);
export const ExportIcsPage = z.object({ ics: z.string(), bytes: count, events: count, next: z.string().nullable() }).strict();

const Issue = z.looseObject({ code: z.string() });
const Brief = z.object({ uid: S.Uid, recurrenceId: S.CalTime, from: Utc, to: Utc }).strict();
export const IntegrityReport = z
  .object({
    valid: z.boolean(),
    issueCount: count,
    issues: z.array(Issue),
    issuesTruncated: opt(z.literal(true)),
    limits: z.object({ events: z.object({ actual: count, max: count }).strict(), bytes: z.object({ actual: count, max: count }).strict() }).strict(),
    resourceConflicts: z
      .object({
        horizon: z.object({ from: Utc, to: Utc, anchor: Utc }).strict().nullable(),
        count,
        pairs: z.array(z.object({ resource: S.Id, a: Brief, b: Brief }).strict()),
        pairsTruncated: opt(z.literal(true)),
        truncated: opt(z.literal(true)),
      })
      .strict(),
  })
  .strict();
const counted = (fields: Record<string, z.ZodType>) => z.array(z.object(fields).strict());
export const DescribeResult = z
  .object({
    engine: z.string(),
    zone: S.ZoneName,
    reads: z.array(z.string()),
    counts: z.object({ calendars: count, events: count, recurring: count, overrides: count, resources: count, availability: count }).strict(),
    size: z.object({ bytes: count, maxBytes: count, events: count, maxEvents: count }).strict(),
    calendars: opt(counted({ id: S.Id, name: opt(z.string()), owner: opt(S.CalAddress), events: count })),
    resources: opt(counted({ id: S.Id, name: opt(z.string()), kind: opt(z.string()), capacity: opt(count) })),
    participants: opt(counted({ addr: z.string(), events: count })),
    availability: opt(counted({ owner: z.string(), zone: opt(S.ZoneName), windows: opt(count) })),
    events: opt(counted({ uid: S.Uid, cal: S.Id, title: opt(z.string()), start: S.CalTime, rrule: opt(z.string()), rdates: opt(count), exdates: opt(count), overrides: opt(count), status: opt(z.string()) })),
    truncated: opt(z.literal(true)),
    omitted: opt(z.record(z.string(), count)),
  })
  .strict();
/** trace: why an instance exists (source: dtstart, rrule n, rdate, override) or why not (reason: exdate, nonexistentLocalTime, notGenerated). */
export const TraceResult = z.union([
  z.looseObject({ uid: S.Uid, recurrenceId: S.CalTime, exists: z.literal(true), start: S.CalTime, end: S.CalTime, from: Utc, to: Utc, source: z.looseObject({ kind: z.enum(["single", "dtstart", "rrule", "rdate", "override"]) }) }),
  z.looseObject({ uid: S.Uid, recurrenceId: S.CalTime, exists: z.literal(false), reason: z.enum(["exdate", "nonexistentLocalTime", "notGenerated"]) }),
]);

/** Another calendar artifact whose busy time a freeBusy or findSlots read includes, read at its own optional tx. */
export const BusySource = z.object({ ctx: CalendarContext, at: opt(Tx) }).strict();
export type BusySource = z.infer<typeof BusySource>;
const read = <T extends z.ZodType>(value: T) => Revision.extend({ value }).strict();
const across = <T extends z.ZodType>(value: T) => Revision.extend({ value, sources: z.array(z.object({ artifact: z.string(), tx: Tx, digest: z.string() }).strict()) }).strict();
const at = { at: opt(Tx) };
const queryOf = <T extends z.ZodObject>(q: T) => q.omit({ read: true } as never) as unknown as z.ZodObject;

export const ExpandQuery = z.object({ window: ReadWindow, cals: opt(z.array(S.Id).min(1).max(256)), uids: opt(z.array(z.string().min(1).max(KIT_LIMITS.maxIdLength)).min(1).max(KIT_LIMITS.maxEvents)), maxInstances: opt(z.number().int().min(1).max(KIT_LIMITS.maxInstancesPerQuery)), evalZone: opt(S.ZoneName) }).strict();
const sources = { sources: opt(z.array(BusySource).max(KIT_LIMITS.maxBusySources)) };

// ----------------------------------------------------------------------------------------------- methods

export type MethodSpec = { kind: "brain" | "read" | "upgrade"; write: boolean; input: z.ZodType; output: z.ZodType; description: string };
const m = (kind: MethodSpec["kind"], write: boolean, input: z.ZodType, output: z.ZodType, description: string): MethodSpec => ({ kind, write, input, output, description });
const none = () => z.object({}).strict();

export const METHODS = {
  create: m("brain", true, z.object({ state: S.State }).strict(), Revision, "Create the artifact from a calendar state (validated: schema, zone, maxEvents, maxStateBytes). Use emptyState(zone) for a new calendar."),
  head: m("brain", false, none(), Revision, "The current tx, digest and engine release id."),
  read: m("brain", false, z.object(at).strict(), Revision.extend({ state: S.State, timeZone: z.string() }).strict(), "The raw calendar state at a tx (default head)."),
  apply: m("brain", true, z.object({ ...Write, edits: z.array(S.Edit).min(1) }).strict(), Written, "Apply semantic edits as one transaction: all or nothing, exact changes, one restore edit as the inverse."),
  revertTo: m("brain", true, z.object({ ...Write, tx: Tx }).strict(), Written, "One new transaction whose state equals read({ at: tx })."),
  changesSince: m("brain", false, z.object({ tx: Tx }).strict(), z.object({ tx: Tx, changes: z.array(ChangeSet) }).strict(), "Every change set after tx, or ChangesUnavailable (reload)."),
  describe: m("brain", false, z.object({ budget: z.number().int().min(1) }).strict(), DescribeResult, "A compact map of the calendar for agents, at most budget bytes of canonical JSON."),
  traceInstance: m("brain", false, z.object({ query: TraceQuery }).strict(), TraceResult, "Brain's trace: why an instance exists, or why it does not. (trace is a reserved Workers handler name.)"),
  verifyIntegrity: m("brain", false, none(), IntegrityReport, "Domain invariants: dangling references, unknown zones, type mismatches, resource double bookings."),
  lastEdited: m("brain", false, z.object(at).strict(), z.object({ tx: Tx, actor: Actor, clockMs: z.number().int() }).strict(), "Who wrote a tx, and the Brain clock it was written with."),
  fork: m("brain", true, z.object({ requestId: Write.requestId, at: opt(Tx), target: CalendarContext }).strict(), Revision.extend({ sourceTx: Tx }).strict(), "Copy the calendar at a tx onto a new artifact (a what-if)."),
  destroy: m("brain", true, none(), z.object({ destroyed: z.literal(true) }).strict(), "Tombstone the artifact: Deleted forever, and it cannot be recreated."),
  expand: m("read", false, ExpandQuery.extend(at).strict(), read(ExpandResult), "Instances in a window, ordered, with provenance."),
  freeBusy: m("read", false, queryOf(FreeBusyQuery).extend({ ...at, ...sources }).strict(), across(FreeBusyResult), "Busy (BUSY, BUSY-TENTATIVE) and unavailable time per participant or resource, optionally with busy time from other calendar artifacts."),
  findSlots: m("read", false, queryOf(FindSlotsQuery).extend({ ...at, ...sources }).strict(), across(FindSlotsResult), "Ranked meeting times for required and optional participants and resources."),
  exportIcs: m("read", false, z.object({ ...at, cal: opt(S.Id), after: opt(z.string().min(1).max(KIT_LIMITS.maxIdLength)), maxBytes: opt(z.number().int().min(4096).max(KIT_LIMITS.maxIcsBytes)), clockMs: opt(z.number().int()) }).strict(), read(ExportIcsPage), "One page of iCalendar text; pass the returned tx as at and next as after for the next page."),
  businessTime: m("read", false, BusinessTimeInput, read(BusinessTimeResult), "Business-day and working-time arithmetic (op: isBusinessDay, addBusinessDays, businessDaysBetween, nextBusinessInstant, previousBusinessInstant, addWorkingTime, workingTimeBetween, workingSpans) on a work calendar; owner and holidayCals read this calendar's availability and stored holiday calendars."),
  migrate: m(
    "upgrade",
    true,
    z.object({ requestId: Write.requestId }).strict(),
    Revision.extend({ journal: z.enum(["replayed", "reidentified"]), migrated: z.object({ from: S.TzdbVersion, to: S.TzdbVersion }).strict().nullable(), written: Written.nullable() }).strict(),
    "Move the artifact to this release after EngineMismatch: re-identify a journal whose replay differs (manager or system only), then apply the migrate edit to this release's tzdb.",
  ),
} as const satisfies Record<string, MethodSpec>;
export type MethodName = keyof typeof METHODS;

// ------------------------------------------------------------------------------------------------- errors

/** Descriptions of the kit's own codes (src/errors.ts); details carry the field, value or limit. */
const KIT_DESCRIPTIONS: Record<string, string> = {
  InvalidEdit: "an edit does not match the edit schema or cannot apply (details.index, issues or reason)",
  InvalidState: "a calendar state does not match the state schema",
  UnknownCalendar: "no calendar with that id",
  UnknownEvent: "no event with that UID",
  UnknownInstance: "the series has no instance with that RECURRENCE-ID",
  UnknownResource: "no resource with that id",
  DuplicateId: "a calendar, resource or UID already exists (also a UID used by another calendar on import)",
  InvalidZone: "an unknown or unmappable time zone (details.zone, reason)",
  InvalidTime: "a malformed date, time or duration, or DTEND before DTSTART",
  InvalidRecurrence: "a malformed or unsupported RRULE, or one that never matches (details.reason noMatch)",
  IcsParseError: "the iCalendar text cannot be imported (details.line, prop, uid)",
  IcsTooLarge: "the iCalendar text is over maxIcsBytes",
  CalendarTooLarge: "the edit would leave more than maxEvents events or maxStateBytes bytes (details.limit, actual, max)",
  Unsupported: "the operation is not available for this artifact or value",
  TooManyInstances: "an expand would yield more than maxInstancesPerQuery instances",
  InvalidQuery: "a read query does not match its schema or is impossible (details.reason)",
  BudgetTooSmall: "describe needs a larger budget (details.min)",
  QueryTooLarge: "a read is over a published query limit (details.limit, actual, max)",
};

/** [retryable, description, raised by]. Only EngineUnavailable is retryable as is. */
export const ERRORS: Record<string, readonly [boolean, string, "brain" | "kit" | "worker"]> = {
  InvalidContext: [false, "bad context shape or version, or issuedAt outside the freshness window (details.reason)", "brain"],
  TenantMismatch: [false, "organization or canvas differs from the artifact's pin", "brain"],
  RoleForbidden: [false, "a viewer called a write method, or a non-manager asked migrate to re-identify a journal", "brain"],
  ArtifactNotFound: [false, "the artifact was never created", "brain"],
  ArtifactExists: [false, "the artifact was already created with different content", "brain"],
  Deleted: [false, "the artifact was destroyed (tombstone)", "brain"],
  InvalidRequest: [false, "bad input shape, field, tx or requestId, or an unknown method", "brain"],
  RequestTooLarge: [false, "the input is over maxInputBytes of JSON (details.limit \"input\", actual, max)", "worker"],
  RequestMismatch: [false, "requestId reused with a different body", "brain"],
  Conflict: [false, "baseTx is not the head (details.headTx)", "brain"],
  ChangesUnavailable: [false, "changesSince cannot answer (details.reason gap | size | release); reload instead", "brain"],
  DeltaTooLarge: [false, "the journaled edits or state are over Brain's maxDeltaBytes", "brain"],
  ResultTooLarge: [false, "the resulting state or response is over Brain's limits", "brain"],
  BudgetExceeded: [false, "describe's answer is longer than the budget", "brain"],
  InvalidBackendResult: [false, "the engine returned a malformed result (a defect; nothing was written)", "brain"],
  EngineMismatch: [false, "this release cannot evaluate the artifact: Brain could not reproduce its recorded digest (details.retryable from Brain), or it was written with another tzdb or state format (details.reason older | newer | state; details.migrate is the edit to apply, or call migrate)", "brain"],
  EngineUnavailable: [true, "trap, overload, reset or unexpected exception (details.reason); retry with the same requestId", "worker"],
  ...Object.fromEntries(
    KIT_ERROR_CODES.filter((c) => c !== "EngineMismatch").map((c) => [c, [false, KIT_DESCRIPTIONS[c] ?? c, "kit"] as const]),
  ),
};
