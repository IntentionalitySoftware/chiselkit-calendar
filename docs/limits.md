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
