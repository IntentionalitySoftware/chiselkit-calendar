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
} as const;
