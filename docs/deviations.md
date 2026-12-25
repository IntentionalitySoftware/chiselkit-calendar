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
adds DTSTART as an RDATE and lowers COUNT by one.

**Corrected in M2 (CHIS-172).** P0 said recurring-ical-events already counts DTSTART. It does not: it
emits a non-matching DTSTART *in addition to* COUNT rule instances (`FREQ=MONTHLY;BYDAY=MO;COUNT=3`
from a Thursday gives four). The P0 vectors never combined COUNT with a non-matching DTSTART, so this
did not show. The adapter now lowers recurring-ical-events' COUNT by one in that case too
(`RecurringIcalEvents._dtstart_counts`), and both engines agree.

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

## M2 — recurrence (CHIS-172)

The recurrence engine (`src/recur/`) has **zero unexplained diffs** against the locked dual oracle on
the 43 RFC vectors, the 2,066 zone-transition expansions and the seeded M2 corpus (5,200 rules and 800
full sets, `vectors/recur/seed.json`, `expected/recur-*.jsonl`). Its RRULE core is a port of
dateutil's period and mask semantics, so it shares dateutil's BYWEEKNO numbering, BYSETPOS positions
and sub-daily stepping, except where an entry below says otherwise.

### D1b — Floating series are not gap-skipped

**CHIS-172.** D1 skips RRULE instances whose local time does not exist *in the DTSTART zone*. A
floating series has no zone of its own, so its instance set (and COUNT) is computed in wall-clock time,
the same for every viewer, as both oracles do with naive datetimes. Each instance is then placed in
the evaluation zone with §3.3.5 (T3): a floating 02:30 on a spring-forward day takes the pre-gap
offset. No oracle difference.

### O2 — BYDAY mixing plain and ordinal days is a union

**CHIS-172.** `FREQ=MONTHLY;BYDAY=MO,1FR` means every Monday plus the first Friday (RFC 5545
§3.3.10: BYDAY values are a list). dateutil keeps the plain and ordinal days as two filters that must
both match, so it yields nothing. The kit takes the union. The generated corpus does not mix the two
forms; `test/recur-unit.test.ts` checks the RFC reading by hand.

### O3 — WEEKLY BYSETPOS counts over the whole WKST week

**CHIS-172.** BYSETPOS selects among "the set of recurrence instances ... within the frequency
interval". dateutil starts a WEEKLY rule's first interval at DTSTART instead of at the WKST day, so a
DTSTART in mid-week sees a truncated first week and different positions. The kit uses the whole week
and then drops candidates before DTSTART, which also makes a series split at any instance expand
identically. Generated WEEKLY+BYSETPOS vectors start on the WKST day (where both readings agree); the
mid-week case is checked by hand.

### U1 — A DATE UNTIL on a timed series includes that whole day

**CHIS-172.** RFC 5545 requires UNTIL to match DTSTART's type, but exporters write
`UNTIL=20270305` on timed series. The kit includes every instance whose local date (DTSTART zone, or
wall clock for floating) is on or before that date. recurring-ical-events reads it as midnight UTC at
the start of the day, which drops the last day's instances in western zones and is not what anyone
writing "until 5 March" means. dateutil refuses the rule. The adapter rewrites such an UNTIL to
23:59:59 local of that day (`normalise_until`, note `until-date-whole-day`) for both engines.

### U2 — A floating UNTIL on a zoned series is a wall time in the DTSTART zone

**CHIS-172.** `UNTIL=20270305T090000` (no `Z`) with `DTSTART;TZID=America/Chicago` is read as
09:00 Chicago (§3.3.5 when it falls in a gap). recurring-ical-events reads it as UTC; dateutil refuses
it. Adapter note `until-floating-in-dtstart-zone`. With a floating or DATE DTSTART, any UNTIL is
compared by its digits as written (what recurring-ical-events does, note `until-as-written`).

### E1 — Instance ends follow RFC 5545 §3.3.10

**CHIS-172.** "If the duration of the recurring component is specified with the DTEND ... property,
then the same exact duration will apply to all the members"; a DURATION is nominal (`P1D` keeps the
wall clock, hours are exact). recurring-ical-events adds Python `timedelta`s to aware datetimes, which
is wall-clock arithmetic, so its ends differ by an hour for instances that span a DST change. dateutil
has no ends. The set adapter recomputes each end with the RFC rule (`_end`), using the override's own
DTEND/DURATION for overrides and THISANDFUTURE-reshaped instances, and an RDATE PERIOD's own length
(an RDATE PERIOD that repeats a rule instance gives that instance its length).

### R2 — recurring-ical-events confuses UTC and local wall times when matching EXDATEs

**CHIS-172, oracle bug.** recurring-ical-events identifies EXDATEs and instances by both their UTC wall
time and their local wall time and intersects the two sets, so an EXDATE whose UTC wall time equals
*another* instance's local wall time (or the reverse) removes that instance too: in America/Denver,
`EXDATE:…T080000` (local) also removes the instance at 02:00 local, which is 08:00 UTC. The kit
matches by instant. When the engines disagree and every instance recurring-ical-events lost is such a
collision, the oracle records the disagreement (`disagreement.note`) and keeps dateutil's instances;
25 of the 5,200 generated rules hit it. None of the 800 sets (recurring-ical-events only) do; a set
that did would fail the gate.

### G1 — A rule that never matches is an error, not an empty series

**CHIS-172.** `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30` has no instances. dateutil iterates to year 9999
and returns DTSTART alone. The kit's iterator gives up after `LIMITS.recurrenceSearchYears` (200) years
of rule time without a candidate and fails with `InvalidRecurrence`, `details.reason = "noMatch"`
(about 2 ms). The sparsest real rules (29 February on a given weekday) recur within 40 years. The
corpus test explains a diff only when the oracle found no rule instance at all (25 of 5,200 rules).

### Choices where both oracles agree (recorded, no adapter)

- RDATE and RECURRENCE-ID values keep the wall time as written: an RDATE at a nonexistent 02:30 is the
  instance 02:30 (§3.3.5 instant), and its RECURRENCE-ID is 02:30.
- RECURRENCE-ID matches by instant (a UTC RECURRENCE-ID overrides a zoned instance). An override whose
  RECURRENCE-ID is not an instance (an orphan) is still emitted; an EXDATE beats an override.
- A DATE EXDATE on a timed series removes every instance on that local date.
- Overrides are complete instances: one with no DTEND/DURATION lasts zero time (one day for DATE); it
  does not inherit the master's length. A cancelled override (`STATUS:CANCELLED`) is still emitted, as
  recurring-ical-events does; consumers such as free/busy skip it.
- RANGE=THISANDFUTURE moves later instances by the override's wall-clock offset from its
  RECURRENCE-ID when both are in the series zone (whole days for DATE series, exact time otherwise),
  and gives them the override's length.
- An RRULE instance in a gap is skipped and not counted even when an RDATE repeats that wall time; the
  RDATE stands on its own (adapter `rule_gap`).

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

## M4 — semantic edits and the Brain binding (CHIS-174)

RFC 5545 has no edit model; these entries record how the kit's edits map onto iCalendar data where
clients differ. None changes an oracle output.

### K1 — A series edit propagates into overrides that still had the master's value

**CHIS-174.** `updateEvent{scope: "series"}` changes the master. An override is a complete instance
(I7), so a field it stores is not inherited. For each patched field other than DTSTART/DTEND/DURATION,
an override whose value equals the master's *old* value takes the new one; an override that was
already different keeps its own. So retitling a series reaches an occurrence that was only moved, while
an occurrence someone retitled keeps its title. Clients differ here; this choice loses no edit.

### K2 — Moving a recurring series moves its exceptions

**CHIS-174.** When a series edit changes DTSTART, every RECURRENCE-ID key, EXDATE and RDATE moves by
the same wall-clock shift (in the DTSTART frame, rewritten in the new DTSTART form), so exceptions stay
on the instances they belonged to. An override that was not moved (its DTSTART equals its
RECURRENCE-ID) moves with the series, keeping its length; an override that had been moved keeps its
own time. Changing a series between all-day and timed drops its overrides, EXDATEs and RDATEs, since
they cannot be mapped.

### K3 — setRecurrence drops exceptions that no longer name an instance

**CHIS-174.** After a rule change, an override whose RECURRENCE-ID the new rule, RDATEs or DTSTART no
longer generate is removed, as are EXDATEs that no longer match a candidate (unless the edit supplies
`exdate` itself, which is kept as given; a DATE EXDATE on a timed series is always kept). Making the
event non-recurring drops all of them. The inverse edit restores everything.

### K4 — Instance and split semantics

**CHIS-174.**
- `updateEvent{scope: "instance"}` and `moveInstance` write a complete override built from the
  instance as it currently expands (master fields, or the fields of the THISANDFUTURE override that
  reshaped it), then apply the patch. `moveInstance` without `end` keeps the instance's length as
  DURATION; moving between all-day and timed needs `end` (`InvalidTime`, `reason: "endRequired"`).
- On a non-recurring event, an instance edit whose RECURRENCE-ID is the event's start edits the
  event itself; `cancelInstance` on it is refused (`InvalidEdit`, `reason: "notRecurring"`; use
  `deleteEvent`, or `updateEvent` with `status: "CANCELLED"`).
- `cancelInstance` adds an EXDATE (deleting one occurrence, as exported calendars record it) and
  removes a plain override at that instance; a THISANDFUTURE override stays, since it still shapes the
  later instances.
- `thisAndFollowing` uses M2's `splitSeries`. The tail's UID is `<uid>_R<recurrence id>`, or
  `<uid>_R<recurrence id>-<n>` when that UID is taken. A split at the first instance is a series edit.
  The patch applies to the tail as a series edit (K1, K2).

### K5 — The affected window is a superset hint

**CHIS-174.** An event change's `window` is a UTC range that contains every instance that changed;
instances outside it did not change (a blocking property test checks this on 400 seeded edits). It is
deliberately loose: it adds the series' maximum instance length plus two hours (and a day for
floating/all-day series) so DST and zone offsets never escape it. `to: null` means the series runs
without end. `null` means the series could not be evaluated, and a UI should re-expand everything.
A `zone` change moves every floating and all-day instance and carries no per-event windows: re-expand
floating and all-day series on a zone change.

### K6 — verifyIntegrity's double-booking horizon is anchored on the data

**CHIS-174.** verifyIntegrity gets no clock. The resource double-booking report covers
[A − 366 days, A + 367 days) in UTC days, where A is the latest start of any resource-booking series,
override or RDATE. Newly created bookings are usually the latest, so the horizon follows current use
and is identical on every host and replay. A CANCELLED instance books nothing; a TRANSPARENT one still
books its room (free/busy ignores it). An override books only the resources it lists (I7). Double
bookings are reported in `resourceConflicts` and do not make the state invalid.

## M5 — free/busy and slot finding (CHIS-175)

RFC 5545 (FREEBUSY, FBTYPE) and RFC 7953 define the vocabulary but not a scheduler. These entries record the kit's choices. The minute-grid brute force in `test/slots-properties.test.ts` encodes the same rules independently and gates them.

### FB1 — TENTATIVE is reported as BUSY-TENTATIVE and blocks slots by default

Two things produce `BUSY-TENTATIVE` intervals: `STATUS:TENTATIVE` on an instance, or `PARTSTAT=TENTATIVE` on the participant's attendee entry. findSlots treats them as busy unless the request sets `tentative: "free"`.

Google's and Outlook's scheduling assistants both show tentative time as occupied, so blocking is the safe default. Keeping a separate type lets an agent relax it. Where busy and tentative overlap, busy wins.

### FB2 — The participant's own attendee entry decides

- `PARTSTAT=DECLINED` is free, even for the organizer or calendar owner. Google lists organizers as attendees and records their decline there.
- `DELEGATED` is free, because the delegate attends instead.
- `ROLE=NON-PARTICIPANT` is free (copied for information only).
- `NEEDS-ACTION` is busy, as in every mainstream client.
- The calendar owner is busy for every event in the calendar unless an attendee entry says otherwise, as in M4's freeBusy.

### AV1 — Availability windows are wall-clock sets of instants

A window `0100–0400` holds every instant whose local time falls inside it. In Chicago:
- on 2027-03-14 that is two hours, because 02:00–03:00 does not exist;
- on 2027-11-07 it is four hours, because 01:00–02:00 happens twice.

The alternative is to resolve the window's two ends with §3.3.5 and take the span between them. That differs when an end falls inside a gap: `compatible` resolution of 02:30 lands at 03:30 daylight time, while the wall-clock set starts at 03:00.

The same rule shapes `earliest`/`latest`, weekly preferred ranges and the step grid. A repeated wall time yields two candidate starts; a skipped one yields none.

### AV2 — Outside an availability record's range the owner is available

RFC 7953 says a VAVAILABILITY constrains only the time between its DTSTART and DTEND. The kit treats time outside that range as available, and an owner with no availability as always available. Floating and DATE `start`/`end` values are placed in the availability's own zone.

### SL1 — Buffers must be free, not available

The meeting itself must lie inside the availability of every required participant and chosen resource. `bufferBefore`/`bufferAfter` only need to be free of busy time.

So a 09:00 start with a 15-minute buffer is allowed for someone who starts work at 09:00. The buffer is travel or preparation time, not meeting time.

### SL2 — The step grid starts at local midnight in the evaluation zone

Candidates are whole steps after local midnight in the evaluation zone, not after the window start. A window starting at 08:07 still offers 08:15, 08:30 and so on.

- With `step: PT1H` and `evalZone: Asia/Kolkata`, starts fall on the half hour UTC.
- A step that does not divide the day restarts at each local midnight.

### SL3 — Slot durations are elapsed time

findSlots durations, buffers and steps count a day as 86,400 s and a week as 7 of those, so a meeting does not stretch across a DST change. Event instances keep M2's RFC rules (E1).

### SL4 — Pools choose in listed order; availability comes from the queried artifact

- A pool's members are tried in the order given, which is the caller's preference. The first complete assignment over all pools wins.
- `readCalendarAcross` merges only busy time from other artifacts. Working hours are read from the queried artifact, which owns its people's and rooms' availability.

## M6 — release, contract and the hosted Worker (CHIS-179)

These are choices about packaging and hosting, not about calendar semantics. None of them changes an instant.

### V1 — Brain's `trace` is `traceInstance` on the Worker

`trace` is a reserved handler name on a Workers `WorkerEntrypoint`, the same list as `fetch`, `scheduled`
and `queue`, so a `Calendars.trace` RPC method cannot be declared. The Worker exposes Brain's `trace` as
`traceInstance` with the same input and result. Node hosts and the kit keep `trace`. The contract and
`release-check` record the rename, and `trace` is refused on the binding (`proof/release/release-check.json`).

### V2 — The Worker's input guard is Brain's delta cap (`maxInputBytes` = 4 MiB)

Brain's `maxRequestBytes` (1 MiB) applies only to job payloads. Over RPC, Brain bounds what it commits
(`maxDeltaBytes`, 4 MiB) and what it returns (`maxResultBytes`, 10 MiB). Any input larger than 4 MiB could
never be committed, so the Worker refuses it as `RequestTooLarge` before it reaches an object. `create`
carries a whole state of up to `maxStateBytes` (3 MiB). A 1 MB `.ics` import is a 1.06 MB request, 25% of the guard
(`proof/brain/worker.json`).

### V3 — `maxBusySources` = 16

`readCalendarAcross` and the Worker's `sources` read one other artifact per source, and each may cold-open
(21–96 ms in workerd, M4). Sixteen covers a team's personal calendars plus rooms. A larger request is
refused as `QueryTooLarge` with `limit: "sources"`. It is not served slowly.

### V4 — The engine gate is not applied on journal replay

Brain replays a journal by calling the backend with no options, and the binding only gates calls that
carry options (live edits and reads). If the gate also ran on replay, a calendar written under an older
tzdb could never be opened to be migrated. Brain's own digest check still guards replay: a tzdb change that
moves a recorded instant makes the replay differ, Brain refuses the artifact, and only a manager or system
`migrate` re-identifies it (`proof/brain/engine-upgrade.json`, the diverged scenario).

### V5 — An older tzdb is simulated in the upgrade proof

The repository pins one tzdb release. `scripts/brain/engine-upgrade.ts` builds an "older" engine from the same
2026f table, relabelled 2026e. It replaces America/Sao_Paulo's POSIX footer with the rule it had before
Brazil dropped DST in 2019, so a weekly Sao Paulo meeting really moves (11:00Z under "2026e", 12:00Z after
migrate). The data is real, but the release label is invented.

### V6 — A calendar without a tzdb stamp is not migratable

A state with no `tzdb` predates v1. Such a state is refused with `EngineMismatch` and `reason: "state"`, and it cannot be migrated:
its inverse would have to restore a missing stamp, and v1 never writes one. No such artifact was deployed.

### V7 — Observability samples 5% of requests

`observability.head_sampling_rate` is 0.05 in both environments. The Worker never logs inputs or calendar
content (the release check fails on any `console` call in the bundle), so this is request metadata only.

### V8 — The standalone consumer declares `URL`

The consumer proof type-checks with no ambient types: no Node types, no DOM. Zod 4's declarations name the
global `URL`, so `consumer/zod-globals.d.ts` declares that one interface. The proof's isolation check
allows exactly that file, the package, zod and TypeScript's own lib files.

## v1.0.1 — the Worker's RPC surface (CHIS-182)

### V9 — Object methods answer by role (Brain's gate, from 1.0.2)

Brain's tombstone registry (`markTombstone`, `tombstonePin`) is an RPC method on every object in the
namespace, although Brain only calls it on `tombstone:<id>` objects. 1.0.0 leaked an artifact's stub
(`Calendars.run`), and `markTombstone` on that stub writes a tombstone into the artifact itself, which then
reads as destroyed.

- 1.0.1 gated by `ctx.id.name` in `CalendarObject`, and let an object with no name answer everything. That was
  a gap (CHIS-183): `ctx.id.name` is fixed by whichever stub first wakes the object, so an artifact woken cold
  through `idFromString` has no name for its lifetime, and `markTombstone` on it again made the calendar
  `Deleted`.
- 1.0.2 drops the calendar's own rule and inherits `BrainObject`'s gate (Brain baf87dc, `tombstoneRegistry`
  in `src/cloudflare.ts`): with a name, `artifact:` objects refuse the registry and `tombstone:` objects refuse
  `call`; without one, the registry is refused once the object holds any table besides `tombstone` (a
  calendar), and `call` is allowed. `CalendarObject`'s own `query`, `migrate` and `injectFault` call the same
  `tombstoneRegistry(ctx, false)`. So destroy and wake never depend on the name, and a live calendar cannot be
  tombstoned through its own object. An object never written cannot be told from an empty registry without a
  name (Brain's stated limit).
- This Worker reaches objects only through `getByName`; the release check refuses a bundle that mentions
  `idFromString` or `newUniqueId`. The release check, `scripts/brain/rpc-surface.ts` (an artifact woken cold
  through `idFromString`) and `scripts/brain/surface.test.ts` refuse a build without the gate.

## Business days and working time (CHIS-251)

These functions have no RFC counterpart. Where spreadsheets, numpy and calendar tools differ, the
entries record the choice; [business-days.md](business-days.md) has the full conventions. Decided by the
builder (CHIS-251) for review.

### BD1 — A business day is a day with working time left

A day is a business day when its windows minus closures leave any working time. A timed closure (12:00–17:00
on Christmas Eve) keeps it a business day with less working time; an all-day closure or a listed holiday
removes it. WORKDAY and numpy have no partial holidays. Counting a shortened day is how offices count
business days, and the oracle corpus uses whole-day holidays only.

### BD2 — Working-time arithmetic stops at span edges

`addWorkingTime` that lands exactly at the end of a span returns that end (17:00), not the next span's start
(09:00 the next working day). Going backward, it stops at a span's start. Both are the same point in working
time; the edge is the one a person names. `previousBusinessInstant` likewise counts a span's end as its own.

### BD3 — Working durations are exact; days are refused

`addWorkingTime` refuses durations with weeks or days (`InvalidQuery`, `reason: "nominalDuration"`). "P1D" of
working time could mean 24 working hours or one business day. `addBusinessDays` answers the second, and
the caller writes the first as `PT24H`.

### BD4 — Overlay events close time whatever their TRANSP

Holiday feeds publish holidays as `TRANSP:TRANSPARENT` so they do not block free/busy. In an overlay, and
in a stored calendar named in `holidayCals`, every instance that is not `STATUS:CANCELLED` is a closure.

### BD5 — No invented observed days

A holiday that falls on a weekend closes only that weekend day. Observed-day rules differ by country and
employer, so the engine applies none: an observed Friday or Monday is a closure only when the data says so
(a dated event in the overlay or an entry in `holidays`). The Christmas 2027 test pins this.

### BD6 — `businessDaysBetween` counts `from`, not `to`; NETWORKDAYS on request

The default follows numpy `busday_count`: `[from, to)`, and when `to` is earlier, minus the count of
`(to, from]`. So the count always includes `from` and excludes `to`, and `businessDaysBetween(d, addBusinessDays(d,
n)) = n` for a business day `d` in either direction. `inclusive: true` gives Excel NETWORKDAYS (both ends;
negated when reversed). The numpy oracle checks both.

### BD7 — A local day that does not exist has no working time

A local date the zone skips entirely (Pacific/Apia's 2011-12-30) has zero length and is never a business day;
numpy, which has no zones, would count it. Listed, not gated: no plausible deadline falls on such a date.

## The local MCP server (CHIS-253)

**Decided by the ChiselKit Calendar Captain (CHIS-144) for David, 2026-12-25:** a thin local stdio server
(`mcp/`, [docs/mcp.md](mcp.md)) over the kit and Brain's Node adapter, with no HTTP, network listeners or
auth, and with the engine's runtime dependencies kept Zod-only. The choices below are the builder's, made
within that brief.

### MC1 — The server issues every context: one local tenant, a manager role

Whoever can start the process and read the data directory owns every calendar in it. Each call gets a
fresh `CallerContext` with organization and canvas `local`, the calendar id as the artifact, actor
`{ kind: "agent", id: "mcp" }` and role `manager`. Brain still checks the context's freshness, the tenant
pin and the role, exactly as it does for the other hosts.

### MC2 — Schema refusals use the engine's codes

The SDK's own input validation is a pass-through. It still advertises the contract's JSON Schema in
`tools/list`. The handler validates with the contract's Zod schemas and refuses with the code the engine
would use: `InvalidEdit` for `apply_edits` and `import_ics`, `InvalidQuery` for the reads, `InvalidRequest`
for the rest. The refusal carries up to eight `{ path, message }` issues. Without the pass-through, the
SDK would answer an untyped text error. Refinements that JSON Schema cannot express (COUNT xor UNTIL,
DTEND xor DURATION) are enforced by Zod and the engine, as on the other hosts.

### MC3 — Tool inputs that differ from the contract's method inputs

Every tool adds `calendar`. Because the server issues the contexts:

- `fork`'s `target` is a calendar id;
- the `sources` of `free_busy` and `find_slots` are `{ calendar, at? }`.

`create_calendar` takes `zone` and optional `cals` instead of a whole state (it creates
`emptyState(zone)` with those sub-calendars). `import_ics` flattens the `importIcs` edit into the tool's
own fields. The business-day tools name the kit's `WorkCalendar` field `work`, because `calendar` is the stored calendar id. With `calendar` they run the `businessTime` read, and without it the stateless function. Every other field is the contract's, unchanged.

### MC4 — A 4 MiB cap on one tool result

A tool result is sent twice, as JSON text and as `structuredContent`, inside the SDK's 10 MB stdio frame.
So a result over 4 MiB of JSON is refused with `ResultTooLarge`, `details.limit` `"mcpResult"`. The
largest realistic answers fit under it (a 50,000-interval `freeBusy` is about 3.5 MB). Inputs over
4 MiB are refused with `RequestTooLarge`, the hosted Worker's guard (V2).

### MC5 — `cross-spawn` is a local POSIX stand-in (test harness only)

The SDK client, a dev dependency used only by the stdio proof, spawns the server through `cross-spawn`.
Its Windows command lookup pulls in two ISC-licensed packages, `which` and `isexe`, which the licence gate
does not allow. A root `overrides` entry replaces it with `mcp/shims/cross-spawn`, which is
`node:child_process`, the same thing `cross-spawn` is on POSIX. The server itself does not use it. To
accept ISC instead, remove the override and the shim, and add ISC to `scripts/licences.ts`.

### MC6 — Not every contract method is a tool

`read` (the raw state), `lastEdited`, `destroy` and `migrate` are not exposed (`businessTime` is, as eight tools):

- `describe` and `export_ics` cover reading;
- a tombstone is irreversible, which is too sharp for an agent tool;
- after a tzdb upgrade, `apply_edits` applies the `details.migrate` edit that `EngineMismatch` carries.

## Known gaps (realism rule: listed, not gated)

- Rejected with `InvalidRecurrence` rather than expanded: BYWEEKNO outside YEARLY, BYSECOND=60, a
  sub-daily FREQ or BYHOUR/BYMINUTE/BYSECOND on an all-day series, and sub-daily BYxxx values that
  INTERVAL can never reach from DTSTART (dateutil raises too).
- BYDAY ordinals beyond the period (`BYDAY=6MO` monthly) never match, so the rule ends with the
  no-match error. BYDAY ordinals in DAILY/WEEKLY rules are ignored, as in dateutil.
- A DTSTART inside a gap combined with a sub-hourly rule can produce two instances at the same instant
  (DTSTART's §3.3.5 instant and the first rule instance after the gap); both count toward COUNT.
- An RDATE or EXDATE whose value type differs from DTSTART (other than the DATE EXDATE above) is
  matched by instant; verifyIntegrity flags it (`exdateTypeMismatch`, `rdateTypeMismatch`).
- A THISANDFUTURE override in a different zone from the series shifts later instances by exact time.
- COUNT rules are walked from DTSTART on every query (no cache): about 5 ms per 100,000 instances. A
  query over thousands of long COUNT series far from their DTSTART is slow (see docs/limits.md).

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
- **Edits (M4):** a series DTSTART change that moves instances onto other weekdays (a Tuesday start on
  a `BYDAY=MO` rule) re-keys exceptions by the same shift, so some may no longer name an instance;
  verifyIntegrity reports them as `overrideWithoutMaster`. Edits never bump SEQUENCE (no iTIP).
- **Free/busy (M5):** times are whole seconds and intervals are reported in UTC only (no FREEBUSY
  property export). findSlots returns one result per start time (the first resource assignment), not
  every room combination, and multi-day meetings are bounded by the window limit. RFC 7953 PRIORITY and
  overlapping VAVAILABILITY components are kept raw by import (I7) and are not evaluated.
- **MCP server:** calendars cannot be listed, because Brain names each artifact's file by a SHA-256 of
  its id, so an agent must keep its calendar ids. Brain's journal re-identification after a tzdb upgrade
  (the hosted `migrate`'s manager path) is not available locally. One server per data directory (Brain's
  exclusive lock). Only POSIX hosts (Linux, macOS) are tested.
