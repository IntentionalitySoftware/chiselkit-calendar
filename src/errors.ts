export const ERROR_CODES = [
  "InvalidEdit",
  "InvalidState",
  "UnknownCalendar",
  "UnknownEvent",
  "UnknownInstance",
  "UnknownResource",
  "DuplicateId",
  "InvalidZone",
  "InvalidTime",
  "InvalidRecurrence",
  "IcsParseError",
  "IcsTooLarge",
  "CalendarTooLarge",
  "Unsupported",
  "TooManyInstances",
  "InvalidQuery",
  "BudgetTooSmall",
  "QueryTooLarge",
  "EngineMismatch",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type Failure = { ok: false; code: ErrorCode; message: string; details?: Record<string, unknown> };
export type Outcome<T> = { ok: true; value: T } | Failure;

export const RETRYABLE: readonly ErrorCode[] = [];

export function failure(code: ErrorCode, message: string, details?: Record<string, unknown>): Failure {
  return details === undefined ? { ok: false, code, message } : { ok: false, code, message, details };
}
