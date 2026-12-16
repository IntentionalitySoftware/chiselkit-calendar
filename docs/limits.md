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
