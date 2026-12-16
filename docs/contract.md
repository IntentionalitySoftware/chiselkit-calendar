# Calendar contract (P0)

The kit is `calendarKit` in `src/kit.ts`. It structurally implements Brain's
`Kit<State, Edit, Change[], State, Edit[] | null>` without importing Brain. `test/kit.test.ts`
checks assignability against Brain's type surface, vendored at cba904e, and against the generic
constraints of `jsonBackend`. In P0, `apply` validates edits and then returns `Unsupported`.
Behaviour lands in M1–M5.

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
  when needed. Unknown properties and components, such as VALARM and X-props, live in `x[]` as raw
  unfolded content lines so they round-trip.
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
re-expand. `previous` holds the inverse edits, or `null` when they would exceed Brain's response
bounds.

## Errors

The codes are in `src/errors.ts`: `InvalidEdit`, `InvalidState`, `UnknownCalendar`, `UnknownEvent`,
`UnknownInstance`, `UnknownResource`, `DuplicateId`, `InvalidZone`, `InvalidTime`,
`InvalidRecurrence`, `IcsParseError`, `IcsTooLarge`, `CalendarTooLarge` and `Unsupported`. None are
retryable. Results follow Brain's envelope:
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

## Time-zone data

`src/tz/tzdb.generated.ts` is the compact table compiled from IANA tzdb **2026f** (see
`tzdb/manifest.json`). The engine never reads host `Intl`/ICU zone data. `ENGINE.version` includes
the tzdb release, so a tzdb upgrade is an engine release with an explicit migration.
