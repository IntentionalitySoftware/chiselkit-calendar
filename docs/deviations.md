# Deviation register

Intentional differences between `@chiselkit/calendar`, RFC 5545 / RFC 7953 and the pinned Python oracle
(python-dateutil 4.0.0, icalendar 7.3.3, recurring-ical-events 3.10.3). Every entry says who decided,
what the kit does, what the oracle does, and how the oracle adapter (`oracle/oracle.py`) normalises
the difference so that expected outputs encode the kit's behaviour. Add an entry before changing
behaviour or the adapter.

## D1 — Nonexistent local times (spring-forward gap)

**Decided by David, 2026-12-16.** RFC 5545 §3.3.10, strict.

| Value | Kit behaviour |
|---|---|
| RRULE-generated instance whose local time does not exist | **Skipped and not counted toward COUNT.** A rule with COUNT=N still yields N instances, taking the next existing ones. |
| Single DATE-TIME: non-recurring DTSTART, RDATE | Kept. Interpreted with the UTC offset **before** the gap (§3.3.5), so 02:30 in a 02:00→03:00 gap is 03:30 after the shift. |
| Ambiguous local time (fall-back overlap) | The **first** occurrence (the pre-transition offset). |

**Oracle behaviour.** dateutil and recurring-ical-events both iterate wall-clock times, emit the
nonexistent 02:30, and `zoneinfo` (fold=0) then resolves it with the pre-gap offset, i.e. they shift
the instance forward and count it. Both already take the first occurrence in an overlap.

**Adapter normalisation** (`expand()` in `oracle/oracle.py`), applied identically to both engines:

1. An instance is *generated-nonexistent* when its wall time does not round-trip through UTC in its
   zone and it is neither DTSTART nor an RDATE value. Those are dropped and listed as
   `gap-dropped:<local>` in the output's `normalised` field.
2. If the rule has COUNT and any of its first COUNT instances is generated-nonexistent, the adapter
   regenerates the rule without COUNT, keeps the first COUNT existing instances, and replaces COUNT
   with `UNTIL=<UTC of the last kept instance>`. The engine then re-expands the full event (RRULE,
   RDATE, EXDATE) natively, and step 1 runs again. Output records `count-regenerated`.
3. COUNT counts rule instances before EXDATE removes any (RFC 5545 §3.8.5.1), so EXDATE never
   "refunds" an instance.

Worked cases, run on both engines by `oracle/test_adapter.py` (`oracle/adapter_cases.json`):

| Case | Rule | Expected |
|---|---|---|
| Brief example | weekly 02:30 America/Chicago from 2027-03-07, COUNT=3 | Mar 7 (08:30Z), Mar 21 (07:30Z), Mar 28 (07:30Z); Mar 14 skipped |
| UNTIL form | same rule, UNTIL=20270322T000000Z | Mar 7, Mar 21 |
| RDATE in gap | RDATE 2027-03-14 02:30 Chicago | kept at 08:30Z (pre-gap offset −06:00) |
| Overlap | daily 01:30 Chicago from 2027-11-06, COUNT=3 | Nov 7 01:30 is the CDT occurrence (06:30Z) |
| EXDATE + gap | daily 02:30 from 2027-03-12, COUNT=4, EXDATE 03-13 | 12, 15, 16 (13 counted then excluded; 14 skipped) |
| DTSTART in gap | daily 02:30 from 2027-03-14, COUNT=2 | Mar 14 at 08:30Z, Mar 15 at 07:30Z (see D1a) |
| Half-hour shift | daily 02:15 Australia/Lord_Howe from 2027-10-02, COUNT=3 | Oct 2, 4, 5; Oct 3 skipped |

The same normalisation runs over 2,066 generated zone-transition expansions (`expected/zones-expand.jsonl`).

### D1a — Recurring DTSTART inside a gap (provisional)

**Assumption by CHIS-145, pending confirmation.** DTSTART is an explicit value and RFC 5545 says it
is always the first instance. So a recurring event whose DTSTART falls in a gap keeps that first
instance, uses the pre-gap offset as in §3.3.5, and counts it toward COUNT. Only later instances
that the rule generates are skipped. This only arises when someone creates a series at a
nonexistent time on the transition day itself.

## O1 — dateutil omits a DTSTART that does not match the rule

dateutil only emits DTSTART when it matches the RRULE, as in the "Friday the 13th" example. RFC 5545
§3.8.5.3 makes DTSTART the first instance and counts it toward COUNT. Before expanding, the adapter
adds DTSTART as an RDATE and lowers COUNT by one. recurring-ical-events already behaves this way.

## R1 — RFC 5545 erratum 3883 (verified)

The HOURLY example `FREQ=HOURLY;INTERVAL=3;UNTIL=19970902T170000Z` prints 09:00, 12:00 and 15:00 EDT.
But 17:00Z is 13:00 EDT, so the rule yields only 09:00 and 12:00. `vectors/rfc5545-rrule.json` keeps
the published rule, with the erratum's expectation, and adds the corrected
`UNTIL=19970902T210000Z` as a separate vector.

## M1 — time-core choices where RFC 5545 is silent

The time core has **zero diffs** against the oracle on all 83,352 resolution points, in both the
`compatible` and `skip` modes (and `reject` maps each gap and overlap to its typed error). These
entries record choices the RFC leaves open; none changes an oracle output.

### T1 — An all-day day whose midnight does not exist starts when the gap ends

**CHIS-171.** Where midnight is skipped (America/Santiago, Asia/Beirut, America/Havana, Brazil until
2019), the DATE's busy interval starts at the transition instant, the first instant whose local date is
that day, not at midnight shifted by the pre-gap offset. A day that a zone skipped entirely
(Pacific/Apia 2011-12-30) is an empty interval. This matches Temporal's `startOfDay`. Where midnight repeats (Havana's November change), the day starts
at the first midnight.

### T2 — Zoned arithmetic resolves the wall time, then adds exact time

**CHIS-171.** `value + P1DT1H` moves the wall clock one day, resolves it with §3.3.5 (pre-gap offset,
first occurrence), then adds one hour of elapsed time. A zoned result is returned as a wall time, so a
result that lands in the second occurrence of a repeated hour reads back as the first occurrence;
this is the same limit as an iCalendar `DTSTART;TZID=…`. Busy bounds never round-trip through the wall
time (`eventBounds` uses `instantAfter`), so they stay exact.

### T3 — Floating values follow the evaluation zone in arithmetic

**CHIS-171.** With an evaluation zone, a floating value is placed in it, so `PT24H` across a DST change
is 24 elapsed hours there and the result's wall time moves by 23 or 25 hours. Without a zone it is plain
wall-clock arithmetic, as Python's naive datetimes do.

### T4 — Lenient DURATION parsing

**CHIS-171.** `parseDuration` accepts two forms outside the RFC grammar that exporters write: weeks
combined with other parts (`P1W2D`) and a skipped time unit (`PT1H30S`). Output is always canonical
RFC text (`P9D`, `PT1H0M30S`, `P2W`, `PT0S`). Fractions, `P1M`/`Y` and lower case are rejected.

## M3 — iCalendar import/export

The gate (`scripts/ics-oracle.ts`) parses every corpus file and the kit's export of it with the locked
icalendar 7.3.3 and compares them semantically (`oracle/ics_oracle.py`). The entries below are what
that comparison deliberately does not compare, or what the kit does differently from icalendar or
from RFC 5545. Each was decided by CHIS-173 (M3) unless noted.

### I1 — An IANA TZID uses tzdb, not the file's VTIMEZONE

RFC 5545 says a VTIMEZONE defines its TZID. When the TZID is an IANA name or link, the kit uses the
pinned tzdb instead and ignores the file's definition, as Google, Apple and Outlook do, and as
icalendar does (a zoneinfo key bypasses the VTIMEZONE). A stale definition (Google's America/Chicago
with pre-2007 rules) therefore does not move instances. A TZID with a path prefix whose tail is an IANA
name (`/mozilla.org/20070129_1/Europe/Berlin`, `/softwarestudio.org/…/America/Chicago`) and a
case-insensitive match (`america/chicago`) map directly too. Links canonicalise (`US/Central` →
`America/Chicago`), so the original TZID text is not kept.

### I2 — Other TZIDs map by matching rules against tzdb

Windows names (`W. Europe Standard Time`), Outlook's `Customized Time Zone`, display names
(`(UTC-08:00) Pacific Time (US & Canada)`) and `tzone://Microsoft/Utc` map to an IANA zone by
evaluating the VTIMEZONE's own STANDARD/DAYLIGHT rules and comparing its offset function, year by year,
with every zone of the pinned tzdb over the years the file uses (first to last year of the values that
reference the TZID, extended to the UNTIL year, or to the clock year + 1 for an unbounded series).

- A zone that agrees in every year wins (`exact: true`).
- Otherwise, a zone must agree in every year from the clock year − 1 on, and the one agreeing in the
  most years wins (`exact: false`). This keeps a 2005 Outlook series whose VTIMEZONE states only the
  2007 US rules on `America/New_York`: Outlook writes current rules only.
- Ties among zones with identical rules break on a city name in the TZID text (`Singapore Standard Time`
  → `Asia/Singapore`, `Tokyo Standard Time` → `Asia/Tokyo`), then the kit's own list of widely used
  zones (`src/ics/vtimezone.ts`, `PREFERRED`), then `Etc/` zones for fixed offsets, then name order. So
  `Romance Standard Time` (Paris) maps to `Europe/Berlin`: same instants, different name.

No external mapping data is used. CLDR's `windowsZones.xml` is under the Unicode License v3, which is
not MIT/Apache-2.0. icalendar maps Windows names with its own table (derived from CLDR) or the
VTIMEZONE, so the oracle compares **instants**, not TZID names.

### I3 — A VTIMEZONE that matches no tzdb zone

For a **non-recurring** event, values in that zone are converted to UTC with the VTIMEZONE's own rules
(the exact instants the file states; the zone name is lost; `zones[].method = "utc-fallback"`). A
**recurring** series in such a zone is refused with `InvalidZone`, `details.reason = "unmatched"`:
converting it to UTC or to a nearest zone would move instances across DST changes. A TZID with no
VTIMEZONE that is not an IANA name, and a VTIMEZONE whose rules use parts other than yearly
BYMONTH/BYDAY/BYMONTHDAY/UNTIL/COUNT, are `InvalidZone` with `details.reason = "unknown"` wherever a
typed value uses them. Raw properties that reference such a TZID keep it as written.

### I4 — Raw-line guards drop whole units; long text is truncated

The P0 guards hold per event and per calendar: at most 64 raw lines (`maxRawPerEvent`), each at most
8,192 characters (`maxRawLength`). A raw property or component that does not fit is **not stored and is
listed in `report.dropped`**: an over-long line (typically Outlook's `X-ALT-DESC;FMTTYPE=text/html`
for a Teams invite) drops its whole unit, and units beyond 64 lines are dropped whole, so a VALARM is
never cut in half. Refusing the import instead would fail entire Outlook exports for an HTML copy of
the description. SUMMARY/LOCATION/DESCRIPTION/CATEGORIES longer than `maxTextLength` are cut at a code
point boundary and listed in `report.truncated`. The corpus stays inside the guards, so the oracle
comparison never sees a dropped line.

### I5 — Regenerated, not preserved

- DTSTAMP of VEVENT, VAVAILABILITY and AVAILABLE is the export clock (`clockMs`); the imported value is
  not stored. VTODO/VJOURNAL keep theirs, since they are preserved raw.
- PRODID, VERSION and CALSCALE:GREGORIAN are written by the exporter.
- VAVAILABILITY/AVAILABLE UIDs are generated from the owner (`chiselkit-availability:<owner>#n`), and
  each AVAILABLE's DTSTART date is re-anchored to the first listed weekday on or after the availability
  start (or 2000-01-03). Only the weekly windows are compared.

### I6 — Canonical form on first import

The first export of an imported file normalises without changing meaning; after that,
export → import → export is byte-exact.

- Fixed property order, parameter order (typed attendee parameters first) and parameter quoting
  (quoted only when a value holds `,` `;` `:`, RFC 6868 for `"` `^` and newlines).
- TEXT re-escaped (`\,` `\;` `\\` `\n`; an unknown escape such as `\:` is kept as written).
- Enumerated values upper-cased; VALUE parameters dropped (the value type is stored); DURATION in
  canonical form (T4).
- RDATE/EXDATE values are grouped onto one line per run of the same value type and zone.
- A zoned RRULE UNTIL is written in UTC. A floating UNTIL with a zoned DTSTART (common, against
  RFC 5545 §3.3.10) is read in DTSTART's zone.
- X-WR-TIMEZONE is kept as a calendar property but not applied: floating times stay floating and are
  evaluated in the calendar's own zone (icalendar likewise leaves them naive).
- Raw lines keep their text except that a TZID parameter is rewritten to the IANA zone it maps to.

### I7 — Shapes the kit models only partly

- VAVAILABILITY maps to the per-owner weekly windows only when it is exactly that shape: an owner
  (ORGANIZER or X-CHISELKIT-OWNER, no parameters), optional DTSTART/DTEND, BUSYTYPE absent or
  BUSY-UNAVAILABLE, and AVAILABLE components that each recur `FREQ=WEEKLY;BYDAY=…` on whole minutes
  within one day, in one zone. Anything else (PRIORITY, a window crossing midnight, SUMMARY in AVAILABLE,
  a second VAVAILABILITY for the owner) is kept raw in the calendar's `x`.
- A RECURRENCE-ID whose master is not in the file (an invitation to one instance) is stored as a
  standalone event whose RECURRENCE-ID stays a raw line, so it exports unchanged (`report.orphans`). A
  later import of the master does not re-link it.
- An override is a complete instance (agreed with M2, CHIS-172): import never copies the master's
  DTEND/DURATION onto it.

### I8 — Leniency icalendar does not share

- `DTSTART;TZID=tzone://Microsoft/Utc:…`, with `://` unquoted in the TZID value, is accepted, as written
  by Microsoft 365. icalendar cannot parse it; the oracle quotes such TZID values before parsing.
- A fold that splits a multi-byte UTF-8 character decodes correctly through `decodeIcs`. icalendar
  decodes before unfolding and substitutes U+FFFD; the oracle unfolds at byte level first.
- A DATE-TIME with both a TZID and a trailing `Z` is read as UTC (the `Z` wins). icalendar reads it as
  wall time in the TZID zone. None of the corpus files contain it.

## Known gaps (realism rule: listed, not gated)

- HOURLY/MINUTELY/SECONDLY rules across a fall-back overlap iterate wall-clock time, as both oracles
  do. The repeated hour is therefore not expanded twice in elapsed time. Sub-daily rules spanning DST
  changes are rare in real calendars.
- Leap seconds (`BYSECOND=60`, `…T235960`) are not modelled. tzdb 2026f declares no further leap seconds.
- Non-Gregorian `RSCALE` (RFC 7529) is not supported.
- Oracle resolution vectors cover offset changes from 1970-01-01 to 2050-12-31 UTC. M1 extends the
  check, in blocking CI, to every offset change from 1900-01-01 to 2100-12-31 in every zone, compared
  with a second zic build (`-b fat -r @1900/@2101`, no footer). Years outside 1900–2100 are computed
  from the same data (before 1900: the TZif history; after 2100: the POSIX footer, periodic over 400
  years) and spot-checked against the footer, but not gated.
- Times are whole seconds. Sub-second precision is not modelled.
- Years 0000–9999 parse; only 1900–2100 is gated (realism rule).
- If a zone has two offset changes less than a gap's width apart, the four sample points per
  transition can overlap the next transition. The generator checks that every point's class matches
  zic's transition data, and none currently collide.
- **iCalendar (M3):** non-UTF-8 files (legacy Windows-1252 exports) are refused as invalid UTF-8. A
  Windows TZID used without any VTIMEZONE is refused (`InvalidZone`), since mapping it would need
  CLDR data. RDATE;VALUE=PERIOD inside a VTIMEZONE observance, and observance rules other than yearly
  BYMONTH/BYDAY/BYMONTHDAY, are not evaluated. EXRULE (deprecated) and RSCALE are refused.
  Unknown-property TZIDs that map to no zone are kept as written, so the export has no VTIMEZONE for
  them. A series over the per-event guards (500 attendees, 1,000 RDATE/EXDATE or overrides) is refused.
