# Calendar contract

The kit is `calendarKit` in `src/kit.ts`. It structurally implements Brain's
`Kit<State, Edit, Change[], State, Edit[] | null>` without importing Brain. `test/kit.test.ts`
checks assignability against Brain's type surface, vendored at baf87dc, and against the generic
constraints of `jsonBackend`. Edits, changes, describe, trace and verifyIntegrity are M4 (below).

## State (`State` in `src/schema.ts`)

Compact JSON. Each series is stored once, and instances are always derived, never materialised.

```ts
{ v: 1, zone, cals: { [id]: Calendar }, events: { [uid]: Event }, res: { [id]: Resource }, avail: { [owner]: Availability } }
```

- **Time values** are single strings: `YYYYMMDD` (DATE), `YYYYMMDDTHHMMSS` (floating),
  `…Z` (UTC) or `…@Area/Location` (zoned). Zones are names from the pinned tzdb and are checked
  against the compiled table at apply time.
- **Event**: `cal`, `start`, `end` | `dur`, `title`, `loc`, `desc`, `status`, `transp`, `org`,
  `att[]` (`addr`, `cn`, `role`, `ps` = PARTSTAT, `rsvp`, `cutype`, raw `x` params), `res[]`
  (resource ids), `cat[]`, `seq`, `rrule` (structured RFC 5545 rule parts in lower case), `rdate[]`,
  `exdate[]`, and `ov`. `ov` maps a recurrence id to an override, with `range: "THISANDFUTURE"`
  when needed. An override is a complete instance (RFC 5545): a field it lacks is absent, never
  inherited from the master. Unknown properties and components, such as VALARM and X-props, live in
  `x[]` as raw unfolded content lines so they round-trip. `xp` holds the parameters of typed properties
  that have no typed slot, keyed by property name (`{ SUMMARY: "LANGUAGE=en-US", ORGANIZER: "CN=Lead" }`),
  in the same format as `Attendee.x`. `rdate[]` items are a `CalTime` or an RDATE;VALUE=PERIOD as
  `{ start, end }` or `{ start, dur }`.
- **zone** is the calendar's own zone. Only `setCalendarZone` changes it; host `Inputs.timeZone`
  never does (the Sheet precedent).
- **Availability** is weekly working windows in a zone, shaped after RFC 7953 VAVAILABILITY.

## Edits (`Edit`)

`addCalendar`, `createEvent`, `updateEvent{scope: instance | thisAndFollowing | series}`,
`moveInstance`, `cancelInstance`, `deleteEvent`, `setRecurrence`, `setAvailability`, `addResource`,
`importIcs`, `setCalendarZone`, and `restore`.

- `addCalendar` was added to the gameplan's vocabulary, because `createEvent` needs a target calendar.
- `restore` is the inverse vocabulary. It sets whole records, or `null` to delete them, so every
  edit, including a thisAndFollowing split, has an exact inverse. Agents do not need to send it.
- `updateEvent.patch`: a field set to `null` removes it; an absent field is left unchanged.

## Changes (`Change[]`) and inverse (`Edit[] | null`)

Each change names the record (`event`, `calendar`, `resource`, `availability` or `zone`), says
whether it was created, updated or deleted, and gives the value afterwards. Event changes carry an
affected UTC `window` (`to: null` means unbounded), so a UI showing one week can tell whether to
re-expand. An `import` change carries what an `importIcs` reported (zones and how they were matched,
dropped and truncated content, orphans, generated UIDs). `previous` holds the inverse edits; Brain
returns `null` when they would exceed its response bounds. See "Semantic edits" below.

## Errors

The codes are in `src/errors.ts`: `InvalidEdit`, `InvalidState`, `UnknownCalendar`, `UnknownEvent`,
`UnknownInstance`, `UnknownResource`, `DuplicateId`, `InvalidZone`, `InvalidTime`,
`InvalidRecurrence`, `IcsParseError`, `IcsTooLarge`, `CalendarTooLarge`, `Unsupported`,
`TooManyInstances`, and from M4 `InvalidQuery` (a malformed read, trace or describe request) and
`BudgetTooSmall` (describe), from M5 `QueryTooLarge` (a freeBusy or findSlots query over a published
limit), and from M6 `EngineMismatch` (below). None are retryable. The hosted Worker adds Brain's codes and
`EngineUnavailable`, the only retryable code; `contract/contract.json` lists all 35. Results follow Brain's envelope:
`{ ok: true, value } | { ok: false, code, message, details? }`.

## Time core (`src/time/`, M1)

Values (`TimeValue`) mirror the compact state strings:

| Kind | State form | Meaning |
|---|---|---|
| `date` | `YYYYMMDD` | All-day DATE, stored as days since 1970-01-01. |
| `floating` | `YYYYMMDDTHHMMSS` | Wall-clock time with no zone, placed in a caller-supplied evaluation zone. |
| `utc` | `…Z` | Epoch seconds. |
| `zoned` | `…@Area/Location` | Wall-clock time in a tzdb zone. Links resolve to the canonical zone on parse (`US/Central` → `America/Chicago`). |

`parseTime`/`formatTime` convert. Unknown zones are `InvalidZone`; malformed or impossible values
(Feb 30, 24:00, second 60) are `InvalidTime`. Times are whole seconds.

**Resolver.** `getZone(name)` returns a compiled `Zone` (undefined for an unknown name). It never asks
the host: offsets come only from the pinned table, with each zone's POSIX footer materialised for
400 years past its last explicit transition and reduced by whole 400-year periods beyond that.

- `zone.offsetAt(instant)`, `zone.toLocal(instant)`: instant → offset and wall time.
- `zone.classify(local)`: `ok`, `overlap` (all instants, earliest first) or `gap` (offsets before and
  after, and `gapEnd`, the instant the clock jumped over that wall time).
- `zone.instant(local, mode)`: the allocation-free hot path, `NaN` when the mode yields no instant.
- `resolveLocal(zone, local, mode)` and `instantToLocal(zone, instant)`: the typed `Outcome` forms.

| Mode | Gap (nonexistent) | Overlap (ambiguous) |
|---|---|---|
| `compatible` (§3.3.5) | offset before the gap, so 02:30 → 03:30 after the shift | first occurrence |
| `skip` (D1 recurrence path) | `{ kind: "nonexistent" }` | first occurrence |
| `reject` | `InvalidTime`, `details.reason = "nonexistent"` | `InvalidTime`, `details.reason = "ambiguous"` |

**Evaluation zone.** `EvalContext = { zone? }`. Floating values resolve in it with `compatible`; a DATE
starts at `startOfDay`: local midnight, or `gapEnd` when midnight is in a gap. A missing zone is
`InvalidZone`.

**Durations** (`parseDuration`, `formatDuration`): weeks and days are nominal and move the wall clock;
hours, minutes and seconds are exact. `addDuration` applies the days first, resolves the wall time
with `compatible`, then adds exact seconds; `instantAfter` returns the resulting instant. A DATE takes
only whole days or weeks. `difference(a, b)` is nominal days between two DATEs, otherwise exact
elapsed time as a time-only duration (`PT23H`). `compare` is a total order: instant, then
DATE < floating < UTC < zoned, then text.

**Event ends** (RFC 5545 §3.6.1, §3.8.2.2, §3.8.2.5). `eventEnd(start, { end?, duration? })`:
DTEND wins when given, must have DTSTART's value type (UTC and zoned may mix; floating only with
floating) and must not precede it; DURATION gives start + duration and must not be negative; with
neither, a DATE lasts one day and a DATE-TIME ends at its start. `eventBounds` returns the busy
interval `[start, end)` as instants, so an all-day event is `[midnight, next midnight)` in the
evaluation zone (23 or 25 hours across DST, shorter when midnight is in a gap).

## Recurrence (`src/recur/`, M2)

**Schema additions.** `Event.rdate` (and `setRecurrence.rdate`) items are `RdateValue`: a `CalTime`, or
an RDATE PERIOD as `{ start, end }` or `{ start, dur }`. Instances and overrides gain `xp` (parameters
of typed properties, for M3's round-trip; recurrence ignores it). `TooManyInstances` joins the error
codes. The text was agreed with M3 so both PRs make the same change.

**`expand(events, window, evalZone?, options?)`** takes a record of series keyed by UID (the shape of
`State.events`) and a UTC window `{ from, to }` (epoch seconds, or `CalTime` text; `to: null` is
unbounded). It returns `Outcome<Expansion>`: values, zones and rules are checked up front, and the
`Expansion` is a lazy iterable. Instances come in (start instant, UID, RECURRENCE-ID) order. An
instance is included when it overlaps `[from, to)`; a zero-length one when `from <= start < to`.
`expandAll` collects into `Outcome<Instance[]>`. Iteration throws `ExpansionError` (its `failure` is
the typed error) when it reaches `LIMITS.maxInstancesPerQuery` (`TooManyInstances`) or the no-match
guard (`InvalidRecurrence`, `details.reason = "noMatch"`).

```ts
type Instance = {
  uid: string;
  recurrenceId: string;   // original start, in the DTSTART form
  start: string; end: string;   // compact CalTime
  from: number; to: number;     // epoch seconds, [from, to)
  source: { kind: "single" } | { kind: "rrule"; n: number } | { kind: "rdate"; index: number } | { kind: "override"; key: string };
  future?: string;        // event.ov key of the THISANDFUTURE override that reshaped this instance
};
```

`source` is the provenance M4's `trace` explains: `rrule.n` counts as COUNT does (DTSTART is 0),
`rdate.index` points into `event.rdate`, `override.key` into `event.ov`.

**Rules** (RFC 5545 §3.3.10, §3.8.5): every FREQ; BYSECOND through BYMONTH, BYWEEKNO, BYYEARDAY,
negative BYMONTHDAY, BYDAY with ordinals, BYSETPOS and WKST; invalid dates (30 February) are skipped.
DTSTART is always the first instance and counts toward COUNT. UNTIL follows U1/U2 when its type differs
from DTSTART. DST policy: D1 (RRULE instances in a gap are skipped and not counted), D1a (a recurring
DTSTART in a gap keeps the pre-gap offset and counts), RDATE §3.3.5, overlap = first occurrence;
floating series follow D1b. EXDATE beats everything; overrides replace the instance with their
RECURRENCE-ID and are complete instances; RANGE=THISANDFUTURE reshapes the later ones. Floating and
all-day series are placed in `evalZone` (T1, T3). The register in `docs/deviations.md` lists every
choice.

**`splitSeries(uid, event, recurrenceId, { evalZone?, tailUid? })`** is "this and following" as a pure
function. It returns `{ head, tail, tailUid }`:
- `head` is the series before the split, ended by an adjusted COUNT (when it had COUNT) or by an UNTIL
  one second before the split (UTC for zoned and UTC series); `null` when the split is the first
  instance.
- `tail` starts at the split instance, keeps the rule with the remaining COUNT, and takes the RDATEs,
  EXDATEs and overrides at or after it. A THISANDFUTURE override from before the split is carried onto
  the tail's first affected instance. The tail's UID defaults to `<uid>_R<recurrence id>`, and it links
  back with a raw `RELATED-TO;RELTYPE=SIBLING:<uid>` line in `x`.

`expand(head) ∪ expand(tail)` equals `expand(event)`, instance for instance, which
`test/recur-properties.test.ts` checks. An id that is not an instance (or is excluded) is
`UnknownInstance`. M4 wires this into `updateEvent{scope: "thisAndFollowing"}`.

## iCalendar import/export (`src/ics/`, M3)

Pure functions; M4 wires `importIcs` into `apply` and `exportIcs` into the kit-owned read entrypoint.

| Function | What it does |
|---|---|
| `decodeIcs(bytes)` | UTF-8 bytes to text. Folds are removed **before** decoding, so a fold that splits a multi-byte character (Google, Outlook) decodes correctly. Invalid UTF-8 is `IcsParseError`. Hosts holding bytes should pass the result to `importIcs`. |
| `parseIcs(text, { zone?, clockMs?, resources? })` | Text to state records (`events`, `avail`, calendar-level raw lines) plus an `ImportReport`. All-or-nothing. |
| `importIcs(state, { cal, ics, mode? }, { clockMs? })` | Applies an `importIcs` edit. Returns `{ state, report }` or a failure; the input state is never modified, and nothing partial is ever returned. |
| `exportIcs(state, { cal?, clockMs, after?, maxBytes? })` | Deterministic iCalendar text, `{ ics, bytes, events, next }`. |

**Import limits and modes.** The `.ics` text is measured in UTF-8 bytes: above `maxIcsBytes` it is
`IcsTooLarge { limit: "icsBytes", actual, max }`. The resulting state must hold at most `maxEvents`
series and `maxStateBytes` canonical bytes, else `CalendarTooLarge { limit: "events" | "bytes", actual, max }`.
A series over a per-event guard (attendees, RDATE/EXDATE, overrides) is `CalendarTooLarge` with
`details.uid`. `merge` (default) upserts by UID; `replace` first removes the calendar's events. A UID that
belongs to another calendar is `DuplicateId`. The target calendar must exist (`UnknownCalendar`).
VCALENDAR properties other than VERSION/PRODID/CALSCALE, and components the kit does not model
(VTODO, VJOURNAL, X- components, VAVAILABILITY it cannot map), go to the calendar's `x` (replace sets
them; merge adds units not already present). METHOD is kept as data.

**Mapping.** UID is the key; DTSTART/DTEND/DURATION, RRULE, RDATE, EXDATE, SUMMARY, LOCATION,
DESCRIPTION, STATUS, TRANSP, ORGANIZER, ATTENDEE (CN, ROLE, PARTSTAT, RSVP, CUTYPE typed, other
parameters in `x`), CATEGORIES and SEQUENCE are typed; RECURRENCE-ID (with RANGE=THISANDFUTURE) keys an
override. Everything else is raw, in file order (properties, then components), with TZID parameters
rewritten to the IANA zone they map to. DTSTAMP is not stored. ATTENDEE/RESOURCES lines that the exporter
wrote for a state resource map back to `res`. URLs, paths and `data:` URIs are ordinary text and are
stored unescaped (Brain 34a48eb+, see limits.md).

**Strict where a value would change meaning** (typed refusals naming `uid`, `prop` and `line`):
invalid DATE/DATE-TIME, DTEND before DTSTART or of a different value type, DTEND with DURATION, no
DTSTART (`IcsParseError`), invalid or unsupported RRULE parts (RSCALE, SKIP), EXRULE, RANGE=THISANDPRIOR
(`InvalidRecurrence`), a TZID that cannot be mapped (`InvalidZone`, `details.reason`), two different
components with one UID or RECURRENCE-ID (`DuplicateId`), a non-Gregorian CALSCALE, malformed lines,
unbalanced BEGIN/END. **Lenient where exports are sloppy:** CRLF, LF or CR line endings; space or tab
folds; blank lines; a byte-order mark; lower-case names; a missing final END:VCALENDAR; identical
duplicate components; a VEVENT without UID (a deterministic `chiselkit-<hash>@generated` UID); unquoted
`TZID=tzone://…`; lenient DURATION (T4).

**Time zones.** A TZID that is an IANA name or link (any case, or behind a path prefix such as
`/mozilla.org/20070129_1/Europe/Berlin`) maps directly. Any other TZID with a VTIMEZONE (Windows names,
"Customized Time Zone", "(UTC-08:00) Pacific Time…") maps by **matching its rules** against every zone
of the pinned tzdb over the years the file uses (deviation I2). No external mapping data is used: CLDR's
windowsZones is Unicode-3.0, not MIT/Apache-2.0. `ImportReport.zones` lists each TZID with the zone,
method (`name`, `prefix`, `rules`, `utc-fallback`), years and whether the match was exact.

**Export.** VCALENDAR (VERSION, PRODID, CALSCALE, preserved calendar properties), then a VTIMEZONE for
every zone used (generated from the pinned tzdb, valid from the year before the earliest value), VEVENTs
by UID (each master then its overrides by RECURRENCE-ID), VAVAILABILITY by owner, preserved calendar
components. Properties in a fixed order with preserved raw lines last; lines folded at 75 octets
without splitting a character; CRLF; every DTSTAMP is `clockMs`. `exportIcs` → `importIcs` → `exportIcs`
is byte-exact. **Paging:** events are paged by UID; each page is a complete VCALENDAR of at most
`maxBytes` (default `maxIcsBytes`, so every page imports back) and holds at least one series; pass
`next` as `after` for the following page (`null` when done). Availability and calendar-level components
come on the first page.

**Report** (`ImportReport`): `created`/`updated`/`deleted` UIDs, `events`, `overrides`,
`availability` owners, `zones`, `dropped` (raw lines over the guards), `truncated` (text over
`maxTextLength`), `orphans` (RECURRENCE-IDs without a master) and `generatedUids`.

## Semantic edits and the Brain binding (M4)

**`calendarKit.apply(state, edits, inputs, { diffLimit? })`** validates the edits (Zod), applies them in
order and is all-or-nothing: the input state is never modified, and a refusal is a typed failure whose
`details.index` names the edit. Records are replaced, never mutated, so unchanged records are shared
with the input.

| Edit | Does | Refuses |
|---|---|---|
| `addCalendar`, `addResource` | add a record | `DuplicateId` |
| `createEvent` | add a series | `DuplicateId`, `UnknownCalendar`, `UnknownResource`, `InvalidZone`, `InvalidTime`, `InvalidRecurrence`, `CalendarTooLarge` (per-event guards) |
| `updateEvent{series}` | patch the master; DTSTART moves carry the exceptions (K2); other fields reach overrides that had the old value (K1) | as createEvent, `UnknownEvent` |
| `updateEvent{instance}`, `moveInstance` | write a complete override for that instance (K4) | `UnknownInstance` (not generated, excluded or skipped) |
| `updateEvent{thisAndFollowing}` | M2 `splitSeries`: the head keeps the UID, the tail is `<uid>_R<rid>` with the patch (K4) | `UnknownInstance` |
| `cancelInstance` | add an EXDATE, drop a plain override | `InvalidEdit` (`reason: "notRecurring"`) |
| `deleteEvent` | remove a series | `UnknownEvent` |
| `setRecurrence` | set RRULE (null removes) and, when given, RDATE/EXDATE; drop exceptions that no longer name an instance (K3) | as createEvent |
| `setAvailability` | set or (null) remove weekly windows of a calendar address or resource | `UnknownResource`, `InvalidZone`, `InvalidTime` |
| `importIcs` | M3 `importIcs` with the host clock | as M3 |
| `setCalendarZone` | change the calendar zone (links resolve to the canonical name) | `InvalidZone` |
| `restore` | set whole records, null deletes (inverse only) | `InvalidZone` |

After the edits, a state with more than `maxEvents` series or `maxStateBytes` canonical bytes is
refused with `CalendarTooLarge { limit: "events" | "bytes", actual, max }`, so Brain's `ResultTooLarge`
is never reached. An edit that does not grow an already over-limit state (a delete) is allowed.

**Result.** `{ state, changes, previous, counts, truncated? }`. `changes` are exact: one change for each
record whose canonical JSON differs (sorted by kind, then key), then one `import` change per import.
`previous` is one `restore` edit holding the prior value of every changed record (`[]` when nothing
changed), so applying it restores the digest. `counts` (Brain `domainCounts`) are `changes`,
`eventsCreated`, `eventsUpdated`, `eventsDeleted`, `calendars`, `resources`, `availability`, `zone` and
`imports`. With `diffLimit`, `truncated: true` is set when there are more changes than the limit; the
kit still returns the complete array, which Brain retains for `changesSince`.

**Affected window** (K5): a superset of every changed instance, in UTC. Created or deleted series: the
series span. A master field changed: the hull of the old and new spans. Only exceptions changed: the
hull of those instances (to the series end for THISANDFUTURE). `to: null` is a series without end;
`window: null` means re-expand everything. A `zone` change means re-expanding floating and all-day
series.

**`describe(state, budget)`** returns at most `budget` bytes of canonical JSON: engine, zone, counts, size
against the limits, then calendars, resources, availability owners and series (by start, then UID) until
the budget runs out (`truncated: true` and `omitted` counts). `BudgetTooSmall` when even the totals do not fit.

**`trace(state, { uid, recurrenceId })`** explains an instance from M2 provenance: `single`, `dtstart`,
`rrule` (`n`, the rule text), `rdate` (`index`, value) or `override` (`key`, `range`, and what generated
the instance it replaces), plus `reshapedBy` for a THISANDFUTURE override. A missing instance returns
`exists: false` with `reason`: `exdate` (which one), `nonexistentLocalTime` (D1) or `notGenerated`.

**`verifyIntegrity(state)`** returns `{ valid, issueCount, issues, limits, resourceConflicts }`. Issues
(at most 100 listed) are structural: `overrideWithoutMaster`, `orphanOverride` (an imported
RECURRENCE-ID without master), `exdateTypeMismatch`/`rdateTypeMismatch` (DATE vs DATE-TIME or floating vs
zoned against DTSTART), `unknownZone`, `danglingCalendar`, `danglingResource`,
`danglingAvailabilityOwner`, `invalidSeries`, `tooManyEvents`, `stateTooLarge`. `resourceConflicts` lists
overlapping bookings of one resource (`count`, up to 100 `pairs`) over a horizon anchored on the data,
because verifyIntegrity has no clock (K6). Double bookings do not make `valid` false.

**Reads (`readCalendar(state, query, { clockMs? })`, `src/read.ts`).** `expand` (`window`, optional
`cals`, `uids`, `maxInstances`, `evalZone`), `freeBusy` and `findSlots` (M5, below) and `exportIcs` (`cal`, `after`, `maxBytes`, `clockMs`; paged by UID). Windows
are `CalTime` text (floating and DATE in the calendar zone) or epoch seconds.

**Binding (`@chiselkit/calendar/brain`, `src/brain.ts`, the only module that imports Brain).**
- `calendarBackend`: `jsonBackend(calendarKit)` plus `transition(state, target)` (one `restore` edit)
  for `revertTo`. Its hooks run the kit on the copy Brain passes, without jsonBackend's extra
  copies (same results; see limits.md).
- `calendarClient(brain)`: `create` validates the initial state (schema, zone, limits).
- `readCalendarAt(brain, ctx, { at?, ...query })`: the kit-owned read entrypoint. Brain `read({ at })`
  → restore → `readCalendar`. It returns `{ tx, digest, engine, value }`. Pass the returned `tx` as `at`,
  and `next` as `after`, to page an export of one revision. `exportIcs` stamps DTSTAMP with the clock of
  that transaction (Brain `lastEdited`), so an export at a tx is reproducible.
- `readCalendarAcross(brain, ctx, query, sources)` (M5): freeBusy or findSlots with busy time from other
  calendar artifacts (below).

The Brain proofs are in `proof/brain/` (see the README).

## Free/busy and slot finding (M5)

Both are pure reads (`src/freebusy.ts`, `src/slots.ts`, `src/spans.ts`) behind `readCalendar` and
`readCalendarAt`. Windows are `[from, to)`, as `CalTime` text or epoch seconds. Every query takes an
optional `evalZone`, which defaults to the calendar zone:
- floating values, DATE values and all-day events are placed in it (M1 T1/T3);
- findSlots uses it for its step grid, for `earliest`/`latest`, and for preferred ranges that have no zone of their own.

Output instants are UTC text. findSlots also gives each slot in the evaluation zone.

**Who is busy.** Only instances that are neither `STATUS:CANCELLED` nor `TRANSP:TRANSPARENT` count, and an override's own values decide for its instance. Among those:
- A resource id is busy when the instance books it (`res`).
- A calendar address is compared case-insensitively. If it has an ATTENDEE entry, that entry decides:
  - `DECLINED`, `DELEGATED` and `ROLE=NON-PARTICIPANT` are free;
  - `TENTATIVE` is tentative;
  - `NEEDS-ACTION`, `ACCEPTED` or no PARTSTAT is busy.
- Without an entry, the organizer and the owner of the event's calendar are busy.
- `STATUS:TENTATIVE` makes every busy participant of that instance tentative instead (FB1).

**`freeBusy`** takes `{ who: [address | resource id], window, evalZone?, external? }`. It returns one record per `who`, in request order: `{ who, kind: "participant" | "resource", intervals: [{ from, to, type: "BUSY" | "BUSY-TENTATIVE" }], unavailable: [{ from, to }] }`.
- **intervals:** clipped to the window, merged per type, ordered and non-overlapping. Where busy and tentative overlap, busy wins; touching intervals of different types stay separate.
- **unavailable:** the time the owner's availability leaves out (RFC 7953 BUSY-UNAVAILABLE). It is empty when the owner has no availability.
- **external:** read-only busy intervals `{ who, from, to, type? }` from outside the artifact; `type` defaults to `BUSY`.

**Availability** (`setAvailability`, the RFC 7953 shape M3 imports) is weekly wall-clock windows in the owner's own zone. A window holds every instant whose local time in that zone falls inside it (AV1):
- on a spring-forward day, the skipped hour is not available;
- on a fall-back day, the repeated hour is available twice.

Outside the record's `start`/`end` the owner is unconstrained, and an owner without availability is always available (AV2). Owners are matched exactly, then case-insensitively for addresses.

**`findSlots`** request:

| Field | Meaning |
|---|---|
| `window` | the search window |
| `duration` | meeting length, as elapsed time (a day is 86,400 s) |
| `required`, `optional` | calendar addresses; a resource id here is treated as a participant |
| `resources` | each entry is a resource id (required) or `{ anyOf: [ids] }`, a pool from which one member is chosen in listed preference order. Members are distinct across the request. |
| `bufferBefore`, `bufferAfter` | time around the meeting that must also be free (not necessarily available); at most a day each |
| `step` | candidate starts are whole steps after local midnight in the evaluation zone; default PT15M |
| `earliest`, `latest` | daily bounds as `HHMM` in the evaluation zone; the meeting must lie inside them |
| `preferred` | weekly ranges `{ from, to, days?, zone? }` or absolute ranges `{ window }` |
| `tentative` | `"busy"` (default) or `"free"`: whether tentative time blocks |
| `maxResults` | default 10 |
| `external` | read-only busy intervals, as for freeBusy |

A candidate is returned when all of these hold:
- every required participant and named resource is free over `[start − bufferBefore, end + bufferAfter)`;
- each of them is available over `[start, end)`;
- each pool can supply a distinct member that is free and available.

Pools take the first assignment in pool order, then member order. It is found with bipartite matching, so an earlier pool's choice never starves a later pool.

**Ranking**, in order of precedence:
1. most optional participants free;
2. entirely inside a preferred range;
3. earliest start;
4. the chosen resource ids. There is one result per start, so the order is total.

Each result explains itself:

```json
{ "rank": 1, "start": "20270104T190000Z", "end": "20270104T200000Z",
  "local": { "start": "20270104T130000@America/Chicago", "end": "…" },
  "required": ["mailto:lead@…"], "optional": { "free": ["mailto:dev@…"], "busy": [{ "who": "…", "reason": "busy" | "tentative" | "unavailable" }] },
  "resources": [{ "id": "room-4b", "pool": 0 }], "preferred": true }
```

The answer also holds:
- `count`;
- `matched`, the number of qualifying starts;
- `searched`: `candidates`, `outsideBounds`, `noResource`, and for each required participant or resource how many candidates it blocked as busy, tentative or unavailable. An empty answer therefore says why.

**Refusals.**
- `InvalidQuery` with `details.reason`:
  - `noParticipants`
  - `duplicateParticipant`
  - `durationNotPositive`
  - `durationExceedsWindow`
  - `emptyBounds`
  - `durationExceedsBounds`
  - `step` (not whole minutes, or over a day)
  - `buffer`
  - `negativeDuration`
  - `emptyPool` (every member is also named directly)

  A schema mismatch is also `InvalidQuery`.
- `UnknownResource` for a resource id the state lacks.
- `InvalidZone`.
- M2's `TooManyInstances` when the window expands to more than `maxInstancesPerQuery` instances.
- `QueryTooLarge { read, limit, actual, max | min }` for each published limit:

| `limit` | Constant | Value |
|---|---|---:|
| `participants` | `maxQueryParticipants` (people plus resources, pool members included) | 64 |
| `window` | `maxFreeBusyDays` / `maxSlotWindowDays` | 366 / 92 days |
| `intervals` | `maxFreeBusyIntervals` (busy plus unavailable in one freeBusy answer) | 50,000 |
| `results` | `maxSlotResults` | 100 |
| `step` | `minSlotStepSeconds` | 300 s |
| `external` | `maxExternalIntervals` | 20,000 |

**Across artifacts.** `readCalendarAcross(brain, ctx, { at?, ...freeBusy | findSlots }, [{ ctx, at? }])`:
1. reads each source artifact at its own tx;
2. takes that source's freeBusy for the query's participants and resources, over the window (plus a day each side for findSlots) in the query's evaluation zone;
3. adds those intervals to the query as `external`.

Availability comes from the queried artifact only. The result carries `sources: [{ artifact, tx, digest }]`.

**describe** lists `reads` and the `participants` the state mentions: organizers, attendees and calendar owners, lower-cased, with event counts. An agent can choose `who` from it without expanding anything.

## Business days and working time (`src/business.ts`, CHIS-251)

`{ read: "businessTime", op, calendar, ... }` (and the hosted method `businessTime`, the same fields without
`read`, plus `at`) runs one business-time operation on a work calendar: weekly wall-clock windows in a zone,
a weekend mask, explicit holidays, `.ics` overlays and, on a stored calendar, an `owner`'s availability and
`holidayCals` (stored calendars whose events are closures). The operations are `isBusinessDay`,
`addBusinessDays`, `businessDaysBetween`, `nextBusinessInstant`, `previousBusinessInstant`, `addWorkingTime`,
`workingTimeBetween` and `workingSpans`. The same operations are stateless functions on the package root
(without `owner` and `holidayCals`). Every convention (WORKDAY counting, NETWORKDAYS on request, span-edge
stops, DST, observed days) is in [business-days.md](business-days.md), with deviations BD1–BD7.

Refusals: `InvalidQuery` (schema; `reason` `zone`, `noWorkingTime`, `nominalDuration`, `window`, `unknownOwner`,
`needsState`), `InvalidZone`, `InvalidTime`, `UnknownCalendar` (`holidayCals`), `IcsParseError` (with
`details.overlay`), `IcsTooLarge` (all overlays over `maxIcsBytes`), and `QueryTooLarge { read: "businessTime", op,
limit, actual, max }`:

| `limit` | Constant | Value |
|---|---|---:|
| `days` | `maxBusinessDays` | 5,000 |
| `searchDays` / `window` | `maxBusinessSearchDays` | 7,320 days |
| `window` (`workingSpans`) | `maxWorkingSpansDays` | 366 days |
| `holidays` | `maxHolidays` | 10,000 |
| `overlays` | `maxHolidayOverlays` | 16 |

## Release, engine identity and the hosted Worker (M6)

**Generated contract.** `contract/source.ts` holds the Zod schema for every hosted method (18), every error
code (35, with its retryability and its origin: Brain, the kit or the Worker) and every published limit (`LIMITS`, with
Brain's restated under `brain`). `npm run contract` writes `contract/contract.ts` (types, no imports,
plus the `CalendarsContract` interface the Worker implements) and `contract/contract.json` (JSON Schema
2020-12). Both are pinned to the engine id, the Brain commit and a SHA-256 of their sources, and
`verify` fails on drift. See [hosting.md](hosting.md) for the three ways to run the engine.

**Engine id.** `ENGINE.version` = `chiselkit-calendar/1.0.2 state/1 tzdb/2026f brain/baf87dc`, and Brain stamps
it on every revision. The state records its tzdb release (`State.tzdb`, set by `emptyState`).

**`EngineMismatch`.** Edits, reads, `describe`, `trace` and `verifyIntegrity` on a state this engine
cannot evaluate are refused with `details: { reason, stored, current, migrate }`:

| `reason` | When | `migrate` |
|---|---|---|
| `older` | `State.tzdb` is an older release | `{ op: "migrate", tzdb: "2026f" }` |
| `newer` | a newer tzdb or state format | `null` (roll forward) |
| `state` | another state format, or no tzdb stamp (pre-v1) | `null` |

A stale (`older`) state accepts only a batch whose first edit is `migrate`, or a `restore` to the current
tzdb. `migrate` produces one change `{ kind: "engine", from, to, zones }` (the zones the calendar uses;
floating and all-day instances follow the calendar zone) and the inverse `restore { tzdb: from }`. Brain's
own `EngineMismatch` (no `reason`) means it could not reproduce the journal. The Worker's `migrate` method
re-identifies the journal (manager or system only) and then applies the edit. The procedure is in
[RELEASES.md](../RELEASES.md).

**Hosted Worker** (`worker/index.ts`, built by `npm run build:worker`). The private entrypoint `Calendars`
holds the 18 methods (Brain's `trace` is `traceInstance`, V1). There is one SQLite `CalendarObject` per artifact id. Every
`fetch` returns 404. An input over `maxInputBytes` is refused as `RequestTooLarge` (V2), and anything that throws
becomes `EngineUnavailable` with `reason` set to `overloaded`, `reset` or `exception`. `freeBusy` and `findSlots` take
`sources` (at most `maxBusySources`, each with its own context) and fan out to the other artifacts' objects.
`npm run release:check` checks the config, the bundle and the runtime behaviour in workerd.

## Time-zone data

`src/tz/tzdb.generated.ts` is the compact table compiled from IANA tzdb **2026f** (see
`tzdb/manifest.json`). The engine never reads host `Intl`/ICU zone data. `ENGINE.version` includes
the tzdb release, so a tzdb upgrade is an engine release with an explicit migration.
