/**
 * Contract limits. maxEvents and maxStateBytes come from the P0 size measurement (docs/size.json,
 * docs/limits.md) against Brain's 4 MiB whole-state cap under jsonBackend. Edits whose resulting
 * state would exceed either are refused with CalendarTooLarge before Brain sees them.
 */
export const LIMITS = {
  maxEvents: 4_000,
  maxStateBytes: 3 * 1024 * 1024,
  maxIcsBytes: 1_000_000,
  maxOverridesPerEvent: 1_000,
  maxRdates: 1_000,
  maxAttendees: 500,
  maxRawPerEvent: 64,
  maxRawLength: 8_192,
  maxTextLength: 8_192,
  maxIdLength: 255,
  maxCount: 100_000,
  /** Instances one expand() query may yield before it fails with TooManyInstances. */
  maxInstancesPerQuery: 20_000,
  /** Years of rule time a recurrence may search without producing a candidate before it fails with InvalidRecurrence (reason "noMatch"). */
  recurrenceSearchYears: 200,
  /** Participants plus resources (pool members included) in one freeBusy or findSlots query (QueryTooLarge). */
  maxQueryParticipants: 64,
  /** Days one freeBusy window may span (QueryTooLarge). */
  maxFreeBusyDays: 366,
  /** Busy plus unavailable intervals one freeBusy answer may hold, about 3.5 MB of JSON (QueryTooLarge). */
  maxFreeBusyIntervals: 50_000,
  /** Days one findSlots search window may span (QueryTooLarge). */
  maxSlotWindowDays: 92,
  /** Results one findSlots query may ask for (QueryTooLarge); the default is defaultSlotResults. */
  maxSlotResults: 100,
  defaultSlotResults: 10,
  /** Smallest findSlots step (QueryTooLarge); the default step is defaultSlotStepSeconds. */
  minSlotStepSeconds: 300,
  defaultSlotStepSeconds: 900,
  /** External busy intervals one query may carry (QueryTooLarge). */
  maxExternalIntervals: 20_000,
  /** Other calendar artifacts one freeBusy or findSlots read may draw busy time from (readCalendarAcross, the Worker's sources; QueryTooLarge). */
  maxBusySources: 16,
  /** Business days one addBusinessDays may move, either way (QueryTooLarge, limit "days"): about 19 years. */
  maxBusinessDays: 5_000,
  /** Days a businessTime search or count may cover (QueryTooLarge, limit "searchDays" or "window"): 20 years. */
  maxBusinessSearchDays: 7_320,
  /** Days one workingSpans window may span (QueryTooLarge, limit "window"). */
  maxWorkingSpansDays: 366,
  /** Explicit holiday dates in one work calendar (QueryTooLarge, limit "holidays"). */
  maxHolidays: 10_000,
  /** Holiday .ics overlays in one work calendar (QueryTooLarge, limit "overlays"); together at most maxIcsBytes (IcsTooLarge). */
  maxHolidayOverlays: 16,
} as const;
