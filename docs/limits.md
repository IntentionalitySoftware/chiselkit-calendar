# Size budget and limits (P0 measurement)

Under `jsonBackend`, Brain (cba904e) refuses any edit whose canonical whole state is larger than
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

## Finding for M4: Brain's `canonical()` refuses common calendar strings

Brain's `canonical()` refuses any string that looks like a URL or path. These were checked against
the pin:

| Value | Refused |
|---|---|
| LOCATION `https://zoom.us/j/81234567890` | yes |
| LOCATION `https://meet.google.com/abc-defg-hij` | yes |
| DESCRIPTION starting `/cc the team` | yes |
| UID `calendar/2027/standup.ics` | yes |
| `data:` URI | yes |
| LOCATION `meet.google.com/abc-defg-hij`, `Room 4B` | no |

Video-call URLs in LOCATION are very common in real calendars. As things stand, one such event
would make the whole artifact fail with `InvalidRequest`. Before M3/M4 imports real data, we need
either a kit-side escaping convention for text fields or a Brain decision (CHIS-105).
