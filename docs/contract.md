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

## Time-zone data

`src/tz/tzdb.generated.ts` is the compact table compiled from IANA tzdb **2026f** (see
`tzdb/manifest.json`). The engine never reads host `Intl`/ICU zone data. `ENGINE.version` includes
the tzdb release, so a tzdb upgrade is an engine release with an explicit migration.
