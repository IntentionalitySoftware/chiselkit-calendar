# Size budget and limits (P0 measurement)

Under `jsonBackend`, Brain (34a48eb) refuses any edit whose canonical whole state is larger than
4 MiB (`ResultTooLarge`). It also caps a request at 1 MiB, a journalled delta at 4 MiB and a result
or retained change set at 10 MiB. None of these are configurable.

## Measurement

`test/size/measure.ts` builds 2,000-event states for four profiles, then measures their canonical
JSON (sorted keys, no whitespace). Locally, it confirms the byte counts match Brain's own
`canonical()` exactly. The data is **synthetic**, generated from seed `chiselkit-calendar/p0/size/1`:
no licence-clean real exports were available. Field shapes follow Google, Outlook and Apple exports.
Results are in [`size.json`](size.json), and `npm run verify` reproduces them.

| Profile | What each event has | Bytes per event | Events under 4 MiB |
|---|---|---:|---:|
| simple | zoned start/end, title, location (50%), description (30%) | 274 | 15,307 |
| recurring with overrides | simple + weekly RRULE, 3 EXDATEs, 4 RECURRENCE-ID overrides | 695 | 6,034 |
| with attendees | simple + organizer, 8 attendees (CN, role, PARTSTAT, RSVP), 40–80-word description | 1,551 | 2,704 |
| with preserved unknown props | attendees + DTSTAMP/CREATED/LAST-MODIFIED, CLASS, PRIORITY, 5 X-MICROSOFT-* props, X-GOOGLE-CONFERENCE, one VALARM | 1,984 | 2,114 |
| typical mix (60/20/15/5) | | 636 | 6,594 |

## Proposed limits (in `src/limits.ts`)

- `maxStateBytes = 3 MiB` (3,145,728). The kit refuses an edit with `CalendarTooLarge` when the
  resulting canonical state would exceed this, so Brain's `ResultTooLarge` is never reached. The
  1 MiB headroom covers growth from a schema migration or tzdb upgrade on an existing artifact. It
  also keeps the change set for an import of a full calendar within Brain's delta limits.
- `maxEvents = 4,000` series. A typical-mix calendar at the limit is 2.5 MB (81% of the budget).
  Attendee-heavy or Outlook-heavy calendars reach the byte limit first, at about 1,600 series.
  `CalendarTooLarge.details` says which limit was hit: `{ limit: "events" | "bytes", actual, max }`.
- `maxIcsBytes = 1,000,000`. One `importIcs` must fit in Brain's 1 MiB request. Larger files are
  refused with `IcsTooLarge`, which names the size. Splitting by calendar or date range is the
  caller's choice.
- Per-event guards: 1,000 overrides, 1,000 RDATE/EXDATE values, 500 attendees, 64 raw lines of up to
  8 KiB each. These bound worst-case work per series and stay well above real exports.

## Recurrence limits (M2, CHIS-172)

`expand()` is lazy, so a caller that takes the first N instances pays for N. Two limits bound what
one query can cost:

- `maxInstancesPerQuery = 20,000`. Pulling the 20,001st instance from one `expand()` throws an
  `ExpansionError` carrying `TooManyInstances` (`details.max`); `expandAll()` returns it as a failure.
  An instance is about 230 bytes of JSON, so a full query is about 4.6 MB, inside Brain's 10 MiB read
  and change-set bound. A year of a daily event is 365 instances; a 4,000-series calendar over a month
  is about 17,000 in the synthetic mix below.
- `recurrenceSearchYears = 200`. The iteration guard: a rule that searches 200 years of rule time
  without producing a candidate fails with `InvalidRecurrence`, `details.reason = "noMatch"` (G1 in
  the deviation register). Real sparse rules (29 February on a weekday) recur within 40 years. The
  guard costs at most about 73,000 day steps.

Existing per-event guards still apply: `maxCount = 100,000`, `maxRdates = 1,000` (RDATE and EXDATE),
`maxOverridesPerEvent = 1,000`.

### Measured (`npm run bench:recur`, Mac mini M4, Node 24.24, best of 5, load average about 2.7)

| Typical rule, whole window | Instances | Time | Instances/s |
|---|---:|---:|---:|
| weekly MO,WE,FR 09:30, 10 years | 1,564 | 0.9 ms | 1.7M |
| daily 08:00, 30 years | 10,958 | 4.8 ms | 2.3M |
| monthly 2nd Tuesday, 50 years | 600 | 0.5 ms | 1.2M |
| monthly last weekday (BYSETPOS=-1), 50 years | 600 | 0.5 ms | 1.3M |
| yearly all-day, 200 years | 200 | 0.2 ms | 0.95M |
| weekly with 50 EXDATEs and 50 overrides, 10 years | 472 | 0.4 ms | 1.1M |

A 4,000-series calendar (60% single events, 20% weekly, 10% daily COUNT=2000 started 2023, 10% monthly
all-day) expanded over March 2027: 16,828 instances in 52 ms. Most of that is the COUNT series, which
are walked from DTSTART.

| Worst case allowed under the caps | Time |
|---|---:|
| SECONDLY rule pulled to the instance cap (20,000) | 8.6 ms |
| YEARLY rule with 86,400 times a day, to the cap | 9.2 ms |
| no-match guard, DAILY `BYMONTH=2;BYMONTHDAY=30` (200 years of days) | 1.1 ms |
| no-match guard, SECONDLY `BYMONTH=2;BYMONTHDAY=30` | 1.6 ms |
| no-match guard, YEARLY `BYMONTH=2;BYMONTHDAY=30` | 0.1 ms |
| COUNT=100,000 DAILY, window at its last year (walks from DTSTART) | 4.8 ms |
| 1,000 RDATEs + 1,000 EXDATEs + 1,000 overrides on a daily series, 3 years | 2.4 ms |

So one series costs at most a few milliseconds per query. The open end is many long COUNT series in
one query: each is walked from DTSTART, so 4,000 series of COUNT=100,000 queried at their end would
take about 19 s. That is far outside real calendars (listed as a known gap); M5 can cache COUNT
boundaries if free/busy ever needs it.

## iCalendar import (M3 measurement)

`scripts/ics-measure.ts` builds the largest realistic `.ics` under `maxIcsBytes` for each export shape
by repeating the VEVENTs of the synthetic corpus (`vectors/ics/`; fresh UIDs, content unchanged), then
imports it into an empty calendar. Results are in [`ics-size.json`](ics-size.json), and `npm run verify`
reproduces them.

| Shape | Series in 1,000,000 bytes | Overrides | .ics bytes / series | State bytes / series | Share of maxStateBytes | Share of maxEvents |
|---|---:|---:|---:|---:|---:|---:|
| Google | 1,040 | 70 | 961 | 952 | 31.5% | 26.0% |
| Outlook (desktop + web) | 929 | 75 | 1,076 | 1,047 | 30.9% | 23.2% |
| Apple | 1,546 | 141 | 647 | 607 | 29.8% | 38.7% |
| Mixed | 1,049 | 82 | 953 | 925 | 30.8% | 26.2% |

So one import of a full 1 MB export holds roughly 900–1,550 series and uses about 30% of
`maxStateBytes`. The `.ics` cap binds first: a state is about as large as the text it came from. A
calendar at `maxEvents` takes three to four imports (or a paged export, whose pages are each at most
`maxIcsBytes` and import back). The corpus events are rich (attendees, Meet/Teams descriptions,
alarms), so plain exports fit more series per megabyte.

**Throughput** (`npm run bench:ics`, Mac mini M4, Node 24.24, best of 7, load average ~3; not part of
verify):

| Shape | Parse | Import (parse + limits + canonical size) | Export |
|---|---:|---:|---:|
| Google | 50.3 MB/s, 52k series/s | 33.9 MB/s, 29.5 ms per 1 MB | 91.5 MB/s, 95k series/s |
| Outlook | 50.1 MB/s, 47k series/s | 35.0 MB/s, 28.6 ms per 1 MB | 71.7 MB/s, 67k series/s |
| Apple | 47.1 MB/s, 73k series/s | 32.9 MB/s, 30.4 ms per 1 MB | 85.6 MB/s, 133k series/s |
| Mixed | 49.2 MB/s, 52k series/s | 34.3 MB/s, 29.1 ms per 1 MB | 65.3 MB/s, 69k series/s |

`decodeIcs` (byte-level unfolding and UTF-8 decoding) runs at about 120–130 MB/s.

## Brain pin and URL-like text

The kit builds against Brain main `34a48eb` (CHIS-170 merged). From that build, domain state, edits,
changes and inverse edits accept any JSON string or key, so URLs (`https://zoom.us/j/…`), paths,
`data:` URIs and path-shaped UIDs are stored **unescaped**, as plain content. Earlier Brain builds
(including the previous pin, cba904e) refused them with `InvalidRequest`. `test/ics-import.test.ts`
imports Zoom and Meet links and a path-shaped UID and, when the local pin is installed, checks the
resulting state with Brain's own `canonical()`.

**Rollback is forward-only.** Brain's release notes record that a cba904e build reopening a store
that holds newly allowed content answers `head()` but refuses `read` (even at tx 0), because its cold
replay re-hashes through the old guard. The Calendar binding must therefore never run on a Brain build
older than 34a48eb.

## Edits under Brain (M4 measurement, CHIS-174)

`npm run measure:brain` (`scripts/brain/measure.ts`) writes [`proof/brain/measure.json`](../proof/brain/measure.json).
It runs the calendar binding in private workerd (`BrainObject` + `calendarBackend`, workerd 2026-12-09)
and in Node SQLite on the Mac mini (Apple M4, Node 24.24). Two sizes, both built from the synthetic
mixed export corpus:

- **typical:** 500 series, 464 KB of state (a busy personal calendar);
- **at the limit:** 3,491 series, 3,070,272 bytes, 97.6% of `maxStateBytes` (three full 1 MB imports plus
  padding).

The workload is 63 applies (moveInstance, series retitle, createEvent, instance patch, round-robin), timed
from the calling process over HTTP (a `head` round trip is 0.4–0.7 ms).

| workerd | typical | at the limit |
|---|---:|---:|
| apply, median / p95 | 6.4 / 7.3 ms | 41.7 / 45.9 ms |
| the kit's own work per edit (in-process) | 2.1 ms | 13.5 ms |
| read (whole state) | 6.8 ms | 46 ms |
| verifyIntegrity | 5.2 ms | 26.4 ms |
| create | 30 ms | 90 ms |
| cold open: first read after a restart (snapshot) | 21 ms | 96 ms |
| full journal replay of 64 tx (snapshot removed) | 90 ms | 519 ms |
| **heap floor:** smallest V8 old space that runs create + 70 applies + restart + read | 16 MiB | 26 MiB |
| workerd process RSS, idle / peak | 53 / 182 MiB | 53 / 473 MiB |

Node SQLite is in the same range (apply 9.3 ms and 59.8 ms; full replay 106 ms and 658 ms).

- **Memory.** The heap floor comes from running workerd with `v8Flags = ["--max-old-space-size=N"]`:
  the whole near-limit edit path, replay included, completes with a 26 MiB old space (24 MiB fails).
  That is a fifth of Cloudflare's 128 MB isolate limit. The RSS peak is the whole process with
  uncollected garbage, because nothing forces V8 to collect; it is not the working set.
- **Cold open.** Brain snapshots every 64 tx, so a cold open restores the snapshot and replays at most
  63 journalled edits: about 8 ms each at the limit, so at most about 0.6 s, and 0.1 s typically.
- **Binding hooks.** `calendarBackend` runs the kit directly on the private copy Brain passes
  (`src/brain.ts`) instead of through jsonBackend's extra restore/checkpoint copies. At the limit a
  median apply takes 41.9 ms rather than 54.5 ms, and the heap floor is 26 MiB rather than 28 MiB.
  The parity proof checks that the results are identical to the standalone kit.

**No limit changes.** At `maxStateBytes` an edit costs about 42 ms and 26 MiB of heap, inside both the
isolate and Brain's 4 MiB `ResultTooLarge` (the kit refuses `CalendarTooLarge` first, at 3 MiB).
`maxEvents = 4,000` stays: the near-limit state holds 3,491 series. The numbers would allow a larger
state, but Brain's 4 MiB whole-state cap is fixed, and the 1 MiB margin under it is kept.
