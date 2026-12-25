# Business days and working time

"What date is ten business days after this Friday?" and "when are sixteen working hours from Friday
15:00 done?" answered for a **work calendar**: weekly wall-clock working windows in an IANA zone, a
weekend mask, and holidays or closures from explicit dates and from `.ics` overlays. The arithmetic runs on
the pinned tzdb 2026f like the rest of the engine, reads no clock and no host zone data, and is
deterministic.

There are two ways in:

- **Stateless functions** on the package root: `isBusinessDay`, `addBusinessDays`, `businessDaysBetween`,
  `nextBusinessInstant`, `previousBusinessInstant`, `addWorkingTime`, `workingTimeBetween` and
  `workingSpans`. Each takes an untrusted query, validates it against its exported `.strict()` schema
  (`IsBusinessDayQuery`, ...) and returns `Outcome<Json>`. `businessTime(query, state?)` takes the
  `BusinessQuery` union (the same fields plus `op`).
- **The `businessTime` read** on a stored calendar: `readCalendar(state, { read: "businessTime", op, ... })`,
  `readCalendarAt` under Brain (with an optional `at` tx), and the hosted Worker's `businessTime` method
  (the same fields without `read`). Only this path accepts `owner` and `holidayCals`, which read the
  stored availability and holiday calendars; `describe` lists it among the reads.

## The work calendar (`WorkCalendar`)

```ts
const calendar = {
  zone: "America/Chicago",
  // Same shape as Availability.windows. Absent: 09:00-17:00 on every day outside the weekend.
  windows: [{ days: ["MO", "TU", "WE", "TH", "FR"], from: "0900", to: "1700" }],
  // Weekdays that are never business days, whatever the windows say. Absent: SA and SU when windows is
  // absent too, else none (the windows alone decide).
  weekend: ["SA", "SU"],
  // DATEs, optionally named; each closes its whole local day.
  holidays: ["20270705", { date: "20271224", name: "Christmas Day (observed)" }],
  // Holiday or closure calendars as .ics text.
  ics: [usHolidaysIcs],
  // Stored calendar only: working hours and zone from the owner's availability, and the events of
  // stored calendars as closures.
  owner: "mailto:maya@acme.example",
  holidayCals: ["us-holidays"],
};
```

- **Zone.** `zone`, else (stored calendar) the owner's availability zone, else the calendar's zone. The
  stateless functions need `zone` (`InvalidQuery`, `reason: "zone"`).
- **Overlays** are parsed with M3's `parseIcs` (so VTIMEZONE matching and every refusal are an import's)
  and expanded with M2 over the span each call needs, a year at a time. Every VEVENT instance that is not
  `STATUS:CANCELLED` closes its span: an all-day event closes its local days, a timed one its hours (a
  half-day closure). `TRANSP` is ignored, because holiday feeds publish holidays transparent (BD4). The
  SUMMARY is the closure's name. Recurring holidays (`FREQ=YEARLY`, `BYMONTH=11;BYDAY=4TH`) expand like any
  series, and several overlays combine.
- **Observed days come only from the data.** A holiday on a Saturday closes the Saturday; nothing moves it
  to Friday unless the overlay or the list holds the observed date (BD5).

## Operations

| `op` | Arguments | Answer |
|---|---|---|
| `isBusinessDay` | `date` | `{ date, businessDay, reason, holidays, workingSeconds }` |
| `addBusinessDays` | `date`, `days` (any sign) | `{ date, holidaysSkipped: [{ date, names }] }` |
| `businessDaysBetween` | `from`, `to`, `inclusive?` | `{ days }` |
| `nextBusinessInstant` | `instant`, `viewZone?` | `{ local, utc, view? }` |
| `previousBusinessInstant` | `instant`, `viewZone?` | `{ local, utc, view? }` |
| `addWorkingTime` | `instant`, `duration` (any sign), `viewZone?` | `{ local, utc, view? }` |
| `workingTimeBetween` | `from`, `to` (instants) | `{ seconds, duration }` |
| `workingSpans` | `window: { from, to }`, `viewZone?` | `{ zone, spans, closures, seconds }` |

Dates are DATE text (`YYYYMMDD`). Instants are CalTime text or epoch seconds, as in `ReadWindow`; floating
and DATE values are placed in the work calendar's zone. (`instant` is not called `at`, because `at` is the
Brain transaction of a read.) Answers give an instant as `local` in the work calendar's zone, `utc`, and
`view` in `viewZone` when asked, so a Chicago deadline can be read in London or Kolkata.

## Conventions

- **Business day.** A local day with working time left after closures. `reason` is `workday`, `holiday`
  (windows open but all closed), `weekend` (in the weekend mask) or `nonWorkingDay` (no window that day).
  A half-day closure keeps the day a business day with less working time (BD1).
- **`addBusinessDays`** is spreadsheet WORKDAY: the start date is never counted, so a start on a
  non-business day rolls to the neighbouring business day in the direction of travel. One business day after
  Saturday 26 December 2026 is Monday the 28th, one before it is Thursday the 24th, and `days: 0` returns the
  date unchanged. In numpy terms: `busday_offset(date, n, roll="backward")` for `n > 0` and `roll="forward"`
  for `n < 0`.
- **`businessDaysBetween`** counts `from` and not `to`, like numpy `busday_count`: business days in
  `[from, to)`, or minus those in `(to, from]` when `to` is earlier (BD6). With `inclusive: true` it counts both
  ends, like Excel NETWORKDAYS (minus NETWORKDAYS(to, from) when reversed). So `addBusinessDays(d, n)` = `e`
  gives `businessDaysBetween(d, e)` = `n` when `d` is a business day.
- **`nextBusinessInstant`** is `instant` when it lies in working time, else the next span's start.
  **`previousBusinessInstant`** is `instant` when it lies in working time or exactly at a span's end, else the
  end of the previous span (Friday 17:00 for a Saturday).
- **`addWorkingTime`** skips non-working time. A result that lands exactly on a span's end stays there (17:00,
  not the next 09:00), and going backward one that lands on a start stays there (BD2). A zero duration
  returns `instant`. Durations are exact time: weeks and days are refused with `reason: "nominalDuration"`,
  because "a working day" is `addBusinessDays` (BD3). Adding then subtracting the same duration returns
  `nextBusinessInstant(instant)`.
- **DST.** Windows are wall clock (deviation AV1). 09:00–17:00 is 8 exact hours on both transition days. A
  window over the skipped hour loses it and one over the repeated hour counts it twice, so a 00:00–06:00
  Sunday night shift is 5 hours on 2027-03-14 and 7 hours on 2027-11-07 in Chicago, and a round-the-clock
  calendar has 23- and 25-hour days.

## Limits

In `LIMITS` and the generated contract. Each refusal is `QueryTooLarge { read: "businessTime", op, limit,
actual, max }`, except overlay bytes (`IcsTooLarge`).

| Limit | Value | `details.limit` |
|---|---:|---|
| `maxBusinessDays` | 5,000 business days per `addBusinessDays` (about 19 years) | `days` |
| `maxBusinessSearchDays` | 7,320 days (20 years) searched or counted | `searchDays` (no answer found), `window` (a count's range) |
| `maxWorkingSpansDays` | 366 days per `workingSpans` window | `window` |
| `maxHolidays` | 10,000 explicit dates | `holidays` |
| `maxHolidayOverlays` | 16 overlays | `overlays` |
| `maxIcsBytes` | 1,000,000 bytes for all overlays together | `IcsTooLarge` |

A search that can never succeed, such as a calendar whose every working day is closed, stops at the
horizon with `searchDays`. Latency: [business-measure.json](business-measure.json) (`npm run measure:business`).

## Worked examples (from `test/business.test.ts`)

The US holiday overlay (`test/business-fixtures.ts`) holds New Year's Day, Martin Luther King Jr. Day,
Memorial Day, Independence Day, Labor Day, Thanksgiving and Christmas as yearly rules, a recurring
12:00–17:00 closure on Christmas Eve, and a cancelled closure.

```ts
const calendar = { zone: "America/Chicago", ics: [US_HOLIDAYS] };

addBusinessDays({ calendar, date: "20261218", days: 10 });
// { date: "20270105", holidaysSkipped: [
//     { date: "20261225", names: ["Christmas Day"] }, { date: "20270101", names: ["New Year's Day"] } ] }

addWorkingTime({ calendar, instant: "20270312T150000@America/Chicago", duration: "PT16H" });
// Fri 15:00-17:00, Mon 09:00-17:00 across the change to daylight time, Tue 09:00-15:00:
// { local: "20270316T150000@America/Chicago", utc: "20270316T200000Z" }   (it started at 21:00Z)

addWorkingTime({ calendar, instant: "20270115T160000@Europe/London", duration: "PT8H", viewZone: "Asia/Kolkata" });
// 16:00 London is 10:00 Chicago; Monday 18 January is MLK Day:
// { local: "20270119T100000@America/Chicago", utc: "20270119T160000Z", view: "20270119T213000@Asia/Kolkata" }

isBusinessDay({ calendar, date: "20261224" });
// { date: "20261224", businessDay: true, reason: "workday", holidays: ["Christmas Eve (half day)"], workingSeconds: 10800 }
```

## How it is checked

- **numpy oracle.** `scripts/business-oracle.ts` answers a seeded corpus of 4,000 cases (3,000
  `addBusinessDays`, 1,000 `businessDaysBetween`, about 40% of the counts inclusive) with numpy 2.5.5
  `busday_offset` / `busday_count` (`oracle/business`, locked with uv) and with the kit: random weekend masks,
  eight zones (Lord Howe and Auckland included), and holidays given as a list, as a `.ics` overlay and as
  yearly RRULEs. The answers are committed as `expected/business-days.jsonl`; `npm test` replays them
  without Python, and `npm run verify` re-runs numpy and requires the file unchanged. 0 differences.
- **Minute-level brute force.** Working seconds, `addWorkingTime` and `nextBusinessInstant` for 84 seeded
  ranges around the 2027 DST changes in Chicago, London, Kolkata and Lord Howe (half-hour DST), with three
  window shapes (office hours, windows around 01:00–03:00, round the clock) and a random holiday each,
  against a walk of every minute through the zone's offsets.
- **Properties.** `addBusinessDays(d, n)` then `-n` returns `d` on business days; adding `n` then `m` equals adding
  `n + m` (either direction); results are monotonic in the date and strictly in `n`. The same additivity and
  monotonicity for `addWorkingTime`, and `workingTimeBetween` inverts it.
- The Brain parity proof runs `businessTime` through `readCalendarAt` on Node SQLite and through the hosted
  Worker, and requires identical answers that match the contract schema.
