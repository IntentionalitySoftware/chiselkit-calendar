# Engine releases

One section per engine release id (`ENGINE.version` in `src/engine.ts`, `engine` in
`contract/contract.json`), newest first. An id has four parts, and each one changes for a reason a host
can act on:

```
chiselkit-calendar/<package version> state/<state format> tzdb/<IANA release> brain/<Brain commit, 7 hex>
```

Brain stamps the id on every revision and refuses (`EngineMismatch`) to open an artifact whose journal
it cannot reproduce. The kit also stamps the tzdb release into the state (`State.tzdb`), so an artifact
written under another tzdb is refused with `EngineMismatch` and a `details.reason` until it is moved
explicitly (below). `Instants` says whether any instant a v1 caller can observe differs from the release
before it.

## Unreleased (on main after 1.0.2)

Instants: none changed. State format, tzdb and Brain pin are those of 1.0.2, and the engine id is unchanged
until a release is cut.

- Business days and working time (docs/business-days.md): stateless functions on the package root, the
  `businessTime` read (`readCalendar`, `readCalendarAt`) and a hosted `businessTime` method, so the Worker
  answers 18 contract methods. New limits `maxBusinessDays`, `maxBusinessSearchDays`, `maxWorkingSpansDays`,
  `maxHolidays` and `maxHolidayOverlays`; deviations BD1–BD7. `describe` lists `businessTime` among the reads.

## chiselkit-calendar/1.0.2 state/1 tzdb/2026f brain/baf87dc

Instants: none changed. State format and tzdb are those of 1.0.1; the Brain pin moves from 34a48eb to
baf87dc (chiselkit-brain#4).

**Security fix. Deploy 1.0.2 rather than 1.0.1** (and never 1.0.0). 1.0.1 gated Brain's tombstone registry
by `ctx.id.name` and let an object with no name answer every method. An object woken cold through
`idFromString` has no name for its lifetime, so a holder of the namespace could again call `markTombstone`
on a live calendar's own object and leave it `Deleted` (CHIS-183, reproduced on the 1.0.1 bundle in local
workerd). This Worker never uses `idFromString`, so the gap needs the namespace binding, which only this
Worker holds, or another Worker in the account binding the class by `script_name`.

- `CalendarObject` inherits Brain baf87dc's gate instead of its own (deviation V9): with no name, the
  registry is refused on any object holding a calendar's tables. `query`, `migrate` and `injectFault` use the
  same `tombstoneRegistry` check.
- The release check refuses a bundle that addresses objects through `idFromString` or `newUniqueId`, and
  wakes a calendar without a name to check the registry is refused and the calendar still answers. Its
  self-test adds both as mutants (19 Worker mutants).
- `scripts/brain/rpc-surface.ts` restarts workerd and wakes the calendar and its registry through
  `idFromString`: `markTombstone` and `tombstonePin` are refused, the calendar is unchanged, and destroy still
  works through the nameless registry.
- `scripts/brain/surface.test.ts` (after Brain's `tests/surface.test.ts`) checks `Calendars` and
  `CalendarObject` against their allow-lists in workerd.
- Persisted format and digests are unchanged by the Brain move (baf87dc adds no storage; it only gates
  calls). Every state digest, change, inverse and read in the proofs is identical; the committed outputs
  differ only by the engine id, the `.ics` `PRODID` and the hashes over that export text. A 70-tx journal
  written by 1.0.1 opens on 1.0.2 at the same digest and accepts writes, and the reverse also opens, so
  nothing refuses a rollback: roll forward only.
- **Never run this release on a Brain older than baf87dc.** Brain 34a48eb has the nameless gap above.

## chiselkit-calendar/1.0.1 state/1 tzdb/2026f brain/34a48eb

**Superseded by 1.0.2** (the registry gate's nameless gap).

Instants: none changed. State format, tzdb and Brain pin are those of 1.0.0.

**Security fix. Do not deploy 1.0.0.** In the 1.0.0 hosted Worker, TypeScript-`private` helpers were RPC
methods, because workerd exposes every method on an entrypoint's prototype chain whatever its TypeScript
visibility. Anyone holding the `Calendars` binding could call `run`, `brainCall` and `readCall`:
`brainCall` forwarded Brain methods outside the contract (`jobStatus` answered), and `run` handed a
caller-supplied callback the Durable Object stub of any artifact, whose `markTombstone`, `tombstonePin` and
other object methods answer without the entrypoint's input guard. It was found on staging (CHIS-181) and
in local workerd. No production deployment of 1.0.0 exists.

- `Calendars` answers exactly the 17 contract methods (plus the `fetch` handler, which answers 404). Its
  routing is module functions, and no method returns or passes on a stub. `CalendarObject`'s helpers and
  fields are `#private`, and each object answers only its role's methods (deviation V9).
- The release check derives every export's RPC surface from its prototype chain in workerd and requires it
  to equal the contract (`Calendars`) or the declared internal surface (`CalendarObject`: `call`,
  `injectFault`, `markTombstone`, `migrate`, `query`, `tombstonePin`; `default`: `fetch`). The hand-written
  not-exposed list that missed the helpers is now only an extra probe. Its self-test refuses a
  TypeScript-`private` helper, a public helper, an inherited method and a getter.
- `verify:brain` runs `scripts/brain/rpc-surface.ts` (`proof/brain/rpc-surface.json`), which calls 1.0.0's
  helpers, the tombstone registry and other names on the binding and on object stubs of a live calendar.
- Journals and states are unchanged. The only output that differs is the package version, in the engine id
  and in the `.ics` `PRODID`; every state digest, change, inverse and read result is identical. 1.0.1
  opens a journal 1.0.0 wrote (Brain skips the engine-stamped snapshots and replays it to the same digest),
  and a 1.0.0 binary would also open one 1.0.1 wrote. Nothing refuses a rollback to 1.0.0, so redeploy
  1.0.1 or later only.

## chiselkit-calendar/1.0.0 state/1 tzdb/2026f brain/34a48eb

**Withdrawn: do not deploy** (see 1.0.1). Instants: first release.

- **v1 (M6).** The package `@chiselkit/calendar` 1.0.0: the kit (`.`, runtime dependency `zod` only),
  the Brain binding (`./brain`, optional peer `@chiselkit/brain` at 34a48eb) and the generated contract
  (`contract/contract.ts`, `./contract.json`). The hosted Worker `chiselkit-calendar` (private
  `Calendars` entrypoint, one SQLite `CalendarObject` per artifact, no HTTP surface) is built from
  this tree by `npm run build:worker`; it is not deployed by this repository.
- M5: `freeBusy`, `findSlots`, `readCalendarAcross` and the query limits.
- M4: semantic edits with exact changes, inverse edits and affected windows; `describe`, `trace`
  (`traceInstance` on the Worker), `verifyIntegrity`; the Brain binding.
- M1–M3: the time core on tzdb 2026f, RFC 5545 recurrence, `.ics` import and paged export.
- New in v1: `State.tzdb` (required), the `migrate` edit, `restore.tzdb`, the `engine` change kind,
  the `EngineMismatch` code, `maxBusySources` (16) and the Worker's `maxInputBytes` guard. A state
  written by a pre-1.0 build has no `tzdb` stamp and is refused with `EngineMismatch`
  (`reason: "state"`, `migrate: null`): create it again from its export. No such artifact was ever
  deployed.

### Journal and rollback compatibility

Forward only.

- A release replays every journal an earlier release wrote, provided Brain reproduces the recorded
  digests. A tzdb change can move an instant that a past edit computed (an `importIcs` that resolved a
  local time, a `thisAndFollowing` split key). Brain then refuses the artifact (`EngineMismatch` with no
  `reason`), and `migrate` re-identifies the journal at its replayed head, by a manager or system caller
  only (below).
- An older release cannot open an artifact written under a newer tzdb: the kit refuses a state stamped
  with a newer tzdb (`reason: "newer"`, `migrate: null`). **Roll forward, never back.**
  `proof/brain/engine-upgrade.json` (`rollbackToOlderRelease`) records the refusal. Brain itself does not
  refuse a head only because its engine id differs: it skips snapshots stamped with another engine id,
  replays the journal and compares state digests. So releases that differ only in the package version
  (1.0.0 and 1.0.1) open each other's artifacts (corrected in 1.0.1).
- Never run this release on a Brain older than 34a48eb. Brain's `canonical()` fix at that commit is what
  lets it read URL- and path-shaped text (meeting links, `.ics` UIDs), which every real calendar holds.

### Upgrading tzdb (the procedure for the next release)

A new IANA release is an engine release, because it can move instances.

1. `npm run tzdb` with the new pin in `tzdb/pin.json`; review the table diff and `tzdb/manifest.json`.
   Bump `TZDB_VERSION` (generated) and the package version; `ENGINE.version` follows.
2. `npm run oracle`, `npm run ics:oracle`, `node scripts/contract.ts`; review every changed expectation
   (a changed instant must be explained by the tzdb NEWS for that zone).
3. `npm run verify` and `npm run verify:brain` (`scripts/brain/engine-upgrade.ts` rehearses the move
   from a simulated older tzdb on the kit, Node SQLite and the Worker), then add a section here with
   `Instants` naming the zones and dates that move.
4. Deploy. Existing artifacts now answer `EngineMismatch` with `details.reason: "older"` and
   `details.migrate: { op: "migrate", tzdb: "<new>" }` on every read and write. Reads at an older tx are
   refused too, because the old instants are no longer computable.
5. The host moves each artifact when it next opens it: Worker `migrate(ctx, { requestId })`, or with
   the kit directly `apply(state, [{ op: "migrate", tzdb }])` (the first edit of a batch; a `restore` to
   the current tzdb is also accepted). The migrate is one journaled transaction whose change is
   `{ kind: "engine", from, to, zones }` (the zones the calendar uses) and whose inverse is
   `restore { tzdb: from }`; a UI should re-expand every window. A viewer cannot migrate
   (`RoleForbidden`), and re-identifying a journal needs a manager or system caller.
