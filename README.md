# chiselkit-calendar

`@chiselkit/calendar` is a headless, deterministic calendar and scheduling engine that follows the ChiselKit standard: RFC 5545 recurrence, IANA time zones from a pinned tzdb release, free/busy, slot finding, semantic edits with exact changes, and `.ics` import/export.

**Status: P0 (contract and oracle lock).** The types, schemas, limits, tzdb pipeline and differential oracle are fixed. The engine itself arrives in M1–M5.

## Layout

| Path | What |
|---|---|
| `src/` | The kit: Zod schemas and types ([docs/contract.md](docs/contract.md)), errors, limits, engine identity, and the compiled tzdb table (`src/tz/`). Runtime dependency: `zod` only. |
| `tzdb/` | `pin.json` (release, URLs, SHA-256) and `manifest.json`, which records the build outputs. |
| `oracle/` | uv-locked Python oracle: python-dateutil, icalendar and recurring-ical-events (LGPL, external test oracle only). |
| `vectors/` | RFC 5545 §3.8.5.3 examples transcribed as data, plus the seed for zone-transition vectors. |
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
- the unit tests.

Locally it also checks the vendored Brain types against the `file:` pin at `../.pins/chiselkit-brain-cba904e`.

To regenerate after an intentional change, run `npm run tzdb`, `npm run oracle` or `node test/size/measure.ts`, then review the diff.

## Licence

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT licence ([LICENSE-MIT](LICENSE-MIT))

at your option (`MIT OR Apache-2.0`).
