# Cloudflare staging proof (v1.0.0)

`staging.json` records one run of the hosted Calendar Worker on real Cloudflare (the CanvasView account), on
2026-12-18 between 03:39Z and 04:15Z. Both Workers were deleted afterwards. The harness is in `scripts/brain/staging*.ts`;
nothing in `verify` or `verify:brain` regenerates this file.

## What ran

- **Calendar Worker:** `chiselkit-staging-calendar`, deployed with `wrangler deploy --env staging` from `dist/worker`
  (`npm run build:worker` at main 1f23f51).
  - `npm run release:check` passed on that exact config and bundle just before the deploy.
  - The module read back from the API has the release-checked SHA-256 (`37af4aa6…`).
  - There were no routes, custom domains, workers.dev subdomain or preview URLs. Public requests to its workers.dev
    and version-preview hostnames returned 404 (Cloudflare error 1042).
- **Host Worker:** `chiselkit-staging-calendar-host` (`scripts/brain/staging-host.ts`). It binds `CALENDAR` (entrypoint
  `Calendars`) and `CALENDAR_DEFAULT` through private Service Bindings, and it is the only way in.
  - It also had no routes, workers.dev or preview URLs, and its `fetch` answers 404.
  - The work ran on a one-minute cron trigger, and the results were read with `wrangler tail`.
  - Plan minutes count from the first tick that ran, so a late cron start shifts nothing.
- **Teardown:**
  1. Deleted the host.
  2. Deployed a 404 stub as `chiselkit-staging-calendar` with migration v2 `deleted_classes: ["CalendarObject"]`.
     This deletes every object and its data, and the namespace list was empty afterwards.
  3. Deleted the calendar script.

  The API then showed no script, Durable Object namespace or custom domain named `chiselkit-staging-calendar*`
  (`evidence.teardown`).

## Parity: byte for byte

There were three independent runs, each on new artifacts. Each part was compared with `proof/consumer/standalone.json`
as `stableJson` bytes, and every part is equal:

- the created digest;
- all 7 steps (changes, inverse, counts, digest and the refusal);
- `expand`, `freeBusy`, `findSlots` and `exportIcs`;
- the `.ics` round trip (a fixed point);
- the final head `5a137b52…`.

Every `exportIcs` passes the script clock. On a real clock, the default DTSTAMP is the revision clock, and that is
the only byte that differs (`revisionClockExport.sameExceptDtstamp: true`).

The RPC checks give results identical to the same harness on the local workerd test artifact:

- `traceInstance`;
- `changesSince` (the six change sets equal the apply changes);
- `lastEdited`;
- `fork` (the source head digest, and the same `expand`);
- `revertTo` (the tx 2 digest, a keyed retry returns the same receipt, and `expand` equals `at: "2"`);
- `destroy` (then `Deleted` for both `head` and re-`create`);
- the refusals `InvalidContext` (bad and stale), `TenantMismatch`, `RoleForbidden` and `RequestTooLarge` (4.2 MB input).

All 35 `fetch` probes through both bindings returned 404.

## Measurements (ms, median; p95 in brackets)

The Cloudflare figures are wall-clock in the host isolate around each RPC, so they include the binding round trip.
"Local" is the same harness on the same bundle in local workerd (Apple M4), with a restart before each cold sample.
"Published" is M4 (`proof/brain/measure.json`) and M5 (`docs/slots-measure.json`, the kit read alone, without Brain).

| | Cloudflare | Local, same harness | Published |
|---|---:|---:|---:|
| **Typical** (500 series, 464 KB) | | | |
| create | 497 [722] | 17.2 | 30.3 |
| head (round-trip floor) | 10 [26] | 0.5 | 0.4 |
| apply, warm (n=720) | 48 [67] | 6.4 | 6.4 |
| read, warm | 35 [75] | 7.0 | 6.8 |
| verifyIntegrity | 31 [54] | 4.9 | 5.2 |
| cold open, first read (n=12) | 303 [1414] | 19.5 | 20.7 (n=1) |
| cold open, first apply (n=12) | 301 [603] | 36.6 | 23.1 (n=1) |
| cold minus the following warm call: read / apply | 131 / 161 | 11.6 / 28.3 | |
| **Near maxStateBytes** (3,070,287 B, 3,491 events) | | | |
| create | 767 [1030] | 84.2 | 90 |
| head | 11 [21] | 0.5 | 0.4 |
| apply, warm (n=720) | 191 [307] | 41.3 | 41.7 |
| read, warm | 161 [277] | 46.7 | 46 |
| verifyIntegrity | 120 [195] | 23.8 | 26.4 |
| cold open, first read (n=12) | 629 [1752] | 94.6 | 96.2 (n=1) |
| cold open, first apply (n=12) | 695 [1668] | 152.2 | 97.4 (n=1) |
| cold minus the following warm call: read / apply | 228 / 374 | 47.3 / 108.9 | |
| **findSlots**, 10 people, 3 rooms, 2 weeks (M5 team, 3,960 series) | | | |
| first call on an evicted object (n=12) | 299 [636] | 47.5 | 8.83 (kit only) |
| warm (n=60) | 153 [318] | 21.1 | 5.37 (kit only) |
| all 10 required, warm (n=60) | 137 [302] | 18.1 | 5.91 (kit only) |

The findSlots results are identical everywhere: the same SHA-256, with 1 and 0 results.

**How to read the table:**
- Cron ticks land in different Cloudflare locations, so the round trip to the objects changes from minute to minute.
  For example, a warm typical read ranged from 23 to 628 ms between ticks (`measure.cloudflare.perTick`). The paired
  "cold minus warm" rows remove that, and they are the better estimate of what a cold open costs. On Cloudflare they
  are paired within each tick; for local they are the difference of the two medians.
- A cold sample is the first call after at least 6 minutes idle. Durable Objects are evicted after 70–140 s.
- Local workerd restarts the whole process, so its cold samples also include isolate start.
- Warm calls are 4–7× slower than local at both sizes, and the head round trip alone is about 10 ms. Applies on
  Cloudflare also wait for a durable SQLite commit before they are acknowledged, which is probably much of the rest.
  This run did not separate the two.

## Limits

There were no limit errors:
- Every call answered `ok` or the intended refusal, with no `EngineUnavailable` and no exceptions.
- Durable Object analytics for the namespace show 0 `exceededCpuErrors`, 0 `exceededMemoryErrors` and 0
  `fatalInternalErrors` over 161 s of object CPU.
- The largest object invocation CPU in the tail sample was 579 ms.

The published limits held:
- `maxStateBytes`: create, 63 applies, reads and cold open near the limit.
- `maxInputBytes`: a 4.2 MB input is refused as `RequestTooLarge`.

## Finding: helpers outside the contract are callable over RPC

`Calendars` declares `run`, `brainCall` and `readCall` as TypeScript `private`. At runtime they are ordinary
methods of the entrypoint, so a binding holder can call them (`privateHelpers` and `notExposed` in
`staging.json`, the same result as local workerd):

- `brainCall` forwards any Brain method name. `jobStatus`, which is not a contract method, answered `JobNotFound`.
- `run(method, ctx, input, callback)` hands a caller-supplied RPC callback the artifact's Durable Object stub. The
  probe reached `tombstonePin`, so `markTombstone`, `query` and the other object methods are reachable around the
  entrypoint's checks.

The release check did not catch this because its list of names that must not be exposed omits these helpers. This
proof reports the finding and does not change the Worker.
