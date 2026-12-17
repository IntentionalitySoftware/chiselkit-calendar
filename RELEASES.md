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

## chiselkit-calendar/1.0.0 state/1 tzdb/2026f brain/34a48eb

Instants: first release.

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
- An older release cannot open an artifact a newer one has written: the newer head carries an engine id
  the older binary did not produce, so Brain refuses it (`EngineMismatch`), and the kit refuses a state
  stamped with a newer tzdb (`reason: "newer"`, `migrate: null`). **Roll forward, never back.**
  `proof/brain/engine-upgrade.json` (`rollbackToOlderRelease`) records the refusal.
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
