# chiselkit-calendar

`@chiselkit/calendar` is a headless, deterministic calendar and scheduling engine that follows the ChiselKit standard: RFC 5545 recurrence, IANA time zones from a pinned tzdb release, free/busy, slot finding, semantic edits with exact changes, and `.ics` import/export.

**Status: M2 (recurrence).** The contract, tzdb pipeline and differential oracle are fixed (P0). M1 adds the time core in `src/time/`: DATE, floating, UTC and zoned values, RFC 5545 durations, and a resolver over the pinned tzdb table. M2 adds the recurrence engine in `src/recur/`: full RRULE, RDATE/EXDATE, RECURRENCE-ID overrides including THISANDFUTURE, a lazy `expand` with provenance, and `splitSeries`. `.ics`, edits and slot finding arrive in M3–M5.

## Layout

| Path | What |
|---|---|
| `src/` | The kit: Zod schemas and types ([docs/contract.md](docs/contract.md)), errors, limits, engine identity, the compiled tzdb table (`src/tz/`) and the time core (`src/time/`). Runtime dependency: `zod` only. |
| `tzdb/` | `pin.json` (release, URLs, SHA-256) and `manifest.json`, which records the build outputs. |
| `oracle/` | uv-locked Python oracle: python-dateutil, icalendar and recurring-ical-events (LGPL, external test oracle only). |
| `vectors/` | RFC 5545 §3.8.5.3 examples transcribed as data, the seed for zone-transition vectors, the seed for the time-core property tests (`vectors/time/seed.json`), and the seed for the generated recurrence corpus (`vectors/recur/seed.json`, generator in `scripts/lib/recur-corpus.ts`). |
| `expected/` | Locked oracle outputs. |
| `docs/` | [Deviation register](docs/deviations.md), [limits](docs/limits.md), [contract](docs/contract.md). |
| `vendor/brain-types/` | Byte-exact copy of Brain's type surface at cba904e, used to type-check the kit in CI. |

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
- the size measurement;
- the unit tests, including the time-core gate (all 83,352 oracle resolution points in each disambiguation mode, and every offset change from 1900 to 2100 in every zone checked against a second, independent `zic -b fat` build) and the recurrence gate (zero unexplained diffs on the 43 RFC vectors, the 2,066 zone-transition expansions, 5,200 generated rules and 800 generated sets, plus the window-union, COUNT-prefix, EXDATE, override and split properties).

Locally it also checks the vendored Brain types against the `file:` pin at `../.pins/chiselkit-brain-cba904e`.

`npm run bench` measures resolver throughput and `npm run bench:recur` recurrence throughput and worst cases (neither is part of verify).

To regenerate after an intentional change, run `npm run tzdb`, `npm run oracle` or `node test/size/measure.ts`, then review the diff.

## Licence

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT licence ([LICENSE-MIT](LICENSE-MIT))

at your option (`MIT OR Apache-2.0`).
