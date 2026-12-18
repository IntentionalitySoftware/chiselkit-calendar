# chiselkit-calendar

`@chiselkit/calendar` is a headless, deterministic calendar and scheduling engine that follows the ChiselKit standard: RFC 5545 recurrence, IANA time zones from a pinned tzdb release, free/busy, slot finding, semantic edits with exact changes, and `.ics` import/export.

**Status: v1.0.2 (security fix).** Engine `chiselkit-calendar/1.0.2 state/1 tzdb/2026f brain/baf87dc`. 1.0.1 closed the hosted Worker's RPC surface to exactly the contract; 1.0.2 moves to Brain baf87dc, whose tombstone-registry gate also holds when an object has no name. **Deploy 1.0.2 or later; 1.0.0 must not be deployed** ([RELEASES.md](RELEASES.md)). M6 adds the generated contract (`contract/contract.ts`, `contract/contract.json`), the hosted Worker (`worker/`, private `Calendars` entrypoint, one SQLite Durable Object per calendar) with a deploy release check and a local workerd test artifact, engine identity with `EngineMismatch` and the `migrate` edit for tzdb upgrades ([RELEASES.md](RELEASES.md)), and a standalone consumer proof of the packed package. Host integrators start at [docs/hosting.md](docs/hosting.md); CanvasView at [docs/canvasview.md](docs/canvasview.md). M5 adds `freeBusy` with FBTYPE detail and availability, `findSlots` for required and optional participants and resources with buffers, bounds, steps, preferred ranges and a deterministic ranking, published query limits, and `readCalendarAcross` for busy time from other artifacts ([contract](docs/contract.md#freebusy-and-slot-finding-m5)). M4 implements every edit with exact changes, affected windows and inverse edits, plus `describe`, `trace`, `verifyIntegrity`, the pure reads (`expand`, `freeBusy`, paged `exportIcs`) and the optional Brain binding `@chiselkit/calendar/brain` ([contract](docs/contract.md#semantic-edits-and-the-brain-binding-m4)). The contract, tzdb pipeline and differential oracle are fixed (P0). M1 adds the time core in `src/time/`: DATE, floating, UTC and zoned values, RFC 5545 durations, and a resolver over the pinned tzdb table. M2 adds the recurrence engine in `src/recur/`: full RRULE, RDATE/EXDATE, RECURRENCE-ID overrides including THISANDFUTURE, a lazy `expand` with provenance, and `splitSeries`. M3 adds `src/ics/`: an RFC 5545/7953 parser, `importIcs` into the state (Windows and custom VTIMEZONEs mapped to IANA zones by matching their rules against tzdb), and a deterministic, paged `exportIcs` that generates VTIMEZONEs from tzdb ([contract](docs/contract.md#icalendar-importexport-srcics-m3)).

## Layout

| Path | What |
|---|---|
| `src/` | The kit: Zod schemas and types ([docs/contract.md](docs/contract.md)), errors, limits, engine identity, the compiled tzdb table (`src/tz/`) and the time core (`src/time/`). Runtime dependency: `zod` only. |
| `tzdb/` | `pin.json` (release, URLs, SHA-256) and `manifest.json`, which records the build outputs. |
| `oracle/` | uv-locked Python oracle: python-dateutil, icalendar and recurring-ical-events (LGPL, external test oracle only). |
| `vectors/` | RFC 5545 §3.8.5.3 examples transcribed as data, the seed for zone-transition vectors, the seed for the time-core property tests (`vectors/time/seed.json`), the seed for the generated recurrence corpus (`vectors/recur/seed.json`, generator in `scripts/lib/recur-corpus.ts`), the synthetic `.ics` corpus shaped like Google, Outlook and Apple exports (`vectors/ics/`, byte-exact) and the seed for the `.ics` property tests (`vectors/ics-seed.json`). |
| `expected/` | Locked oracle outputs, the kit's export of each corpus file (`expected/ics/`) and the icalendar round-trip verdicts (`ics-oracle.jsonl`). |
| `docs/` | [Deviation register](docs/deviations.md), [limits](docs/limits.md), [contract](docs/contract.md). |
| `vendor/brain-types/` | Byte-exact copy of Brain's type surface at baf87dc, plus `brain.d.ts`, a shim declaring `jsonBackend` and `canonical`, so CI can type-check the kit and `src/brain.ts` without the private Brain repo. |
| `scripts/brain/`, `proof/brain/` | The Brain proofs and measurements, and their committed results with the tested Brain SHA. |
| `contract/` | `source.ts` (Zod schemas for the 17 hosted methods, 35 error codes, every published limit) and the generated `contract.ts` / `contract.json`. |
| `worker/` | The hosted Worker. `npm run build:worker` writes `dist/worker/` (deploy bundle, `wrangler.json`, manifest) and `dist/workerd/` (the same bundle behind a local Service Binding). |
| `consumer/`, `proof/consumer/` | The standalone consumer (the packed package and zod only) and its committed results, which Node SQLite and the Worker must reproduce. |
| `proof/release/` | The release check's record of the built Worker: config, bundle, the RPC surface of every export, and runtime behaviour in workerd. |

## Verify

Requires Node 24.12+, `uv`, `make`, a C compiler and network access to `data.iana.org` (downloads are cached in `.cache/`).

```sh
npm ci
npm run verify
```

`verify` is the single gate. It runs:

- the licence check;
- strict typechecks (the kit is also checked without Node types);
- a rebuild of tzdb 2026f from the pinned tarballs, using zic built from the same release, compared byte-for-byte with the committed table and TZif digest;
- regeneration of the seeded vectors and a re-run of the oracle, compared with `expected/`;
- the D1 adapter worked cases;
- the size measurement and the largest realistic `.ics` import per export shape (`docs/ics-size.json`);
- the `.ics` round-trip gate: every corpus file is imported and exported, and the locked icalendar 7.3.3 must find the export semantically equal to the original, with every exported VTIMEZONE matching the pinned tzdb;
- the host determinism check (`scripts/slots-hosts.ts`): 240 seeded freeBusy and findSlots reads give byte-identical JSON in Node (twice) and in a private workerd isolate, matching `expected/slots-hosts.json`;
- the contract drift check (`contract/contract.ts` and `.json` equal a fresh generation);
- the release check's self-test (a good config and two good Workers pass, one with a `#private` helper; 33 config and 17 Worker mutants are refused, run in workerd, including a TypeScript-`private` helper, a public helper, an inherited method and a getter on `Calendars`, a TypeScript-`private` and an inherited method on `CalendarObject`, an artifact object that answers the tombstone registry and a second exported entrypoint);
- the standalone consumer proof: `npm pack`, install the tarball and zod into an empty directory, type-check strictly with no ambient types, run the shared script, compare with `proof/consumer/standalone.json`;
- the unit tests, including the free/busy and slot-finding gate (400 seeded scenarios around DST days in Chicago, London, Kolkata, New York and Lord Howe, each findSlots and freeBusy answer compared with a minute-grid brute force: completeness, ranking, no busy overlap including buffers, inside everyone's availability),  the time-core gate (all 83,352 oracle resolution points in each disambiguation mode, and every offset change from 1900 to 2100 in every zone checked against a second, independent `zic -b fat` build), the recurrence gate (zero unexplained diffs on the 43 RFC vectors, the 2,066 zone-transition expansions, 5,200 generated rules and 800 generated sets, plus the window-union, COUNT-prefix, EXDATE, override and split properties) and the `.ics` gates (export → import → export byte-exact on the corpus and on seeded random states, folding/escaping properties, generated VTIMEZONEs for all 344 zones).

Locally it also checks the vendored Brain types against the `file:` pin at `../.pins/chiselkit-brain-baf87dc`.

### Brain proofs

```sh
npm run verify:brain   # needs a chiselkit-brain checkout at baf87dc7f03f4ad0384c5f0c0fc371d75cf208ae
```

The checkout is found through `CHISELKIT_BRAIN_DIR`, else `../.pins/chiselkit-brain-baf87dc`. The script
checks its commit, links it as `node_modules/@chiselkit/brain`, type-checks `src/brain.ts`, the proofs and the
Worker against the real package, builds the Worker and runs the release check on the build (including the
RPC surface of every export, read from its prototype chain in workerd), then runs `rpc-surface.ts` (names
outside the contract, among them 1.0.0's helpers and Brain's tombstone registry, are refused over the
binding and on object stubs of a live calendar, which is unchanged afterwards), `scripts/brain/proofs.ts --check`, `worker-proof.ts` (the Worker's reads equal Node's at two txs, every
method's result matches its contract schema, tenancy and limits), `engine-upgrade.ts` (a calendar from a
simulated older tzdb is refused until migrated, on the kit, Node and the Worker; rollback is refused) and
`consumer-hosted.ts` (Node SQLite and the Worker reproduce the standalone consumer exactly). `proofs.ts`
uses Brain's own `assertEditParity` on a realistic 21-step edit script (thisAndFollowing splits, an import
with Zoom and Meet URLs and a path-shaped UID, refusals, an atomic batch, a diffLimit import, an undo),
comparing the standalone kit, Node SQLite and the hosted Worker (the workerd test artifact). It then runs a durability scenario on both hosts:
restart/replay, snapshot fallback, retry receipts and `RequestMismatch`, `baseTx` `Conflict`,
`changesSince` and `ChangesUnavailable`, `revertTo` (read equals read at the tx), freeBusy and findSlots
through `readCalendarAt` at every past tx (equal to the pure reads on the script's state at that tx), a fork
what-if (verifyIntegrity, freeBusy and findSlots on the source and the fork), `readCalendarAcross` with a
second artifact's busy time, and `destroy`. Results must equal the committed `proof/brain/parity.json` and `durability.json`
(`npm run prove:brain` rewrites them). `npm run measure:brain` writes `proof/brain/measure.json`
(see [limits](docs/limits.md#edits-under-brain-m4-measurement-chis-174)).

`npm run measure:slots` writes `docs/slots-measure.json` (see [limits](docs/limits.md#freebusy-and-slot-finding-m5-measurement-chis-175)). `npm run bench` measures resolver throughput, `npm run bench:recur` recurrence throughput and worst cases, and `npm run bench:ics` parse/import/export throughput (none is part of verify).

To regenerate after an intentional change, run `npm run tzdb`, `npm run oracle`, `npm run ics:oracle`, `node test/size/measure.ts`, `node scripts/ics-measure.ts` or `npm run slots:hosts`, then review the diff.

## Licence

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT licence ([LICENSE-MIT](LICENSE-MIT))

at your option (`MIT OR Apache-2.0`).
