# Hosting @chiselkit/calendar

For a host developer choosing how to run the calendar engine. There are three ways to run it, and all three
give the same answers: `proof/consumer/` runs one script on all three and compares every change,
digest, read and `.ics` byte.

| | Direct (the kit) | Brain in your process | The hosted Worker |
|---|---|---|---|
| Import | `@chiselkit/calendar` | `@chiselkit/calendar/brain` + `@chiselkit/brain` | none: a Service Binding to `chiselkit-calendar`, entrypoint `Calendars` |
| You own | storage, history, concurrency, auth | auth (a `CallerContext` per call) | auth (a `CallerContext` per call) |
| You get | pure functions over a JSON state | journal, receipts, undo, `changesSince`, `revertTo`, `fork`, tenancy | the same, one SQLite Durable Object per calendar, no HTTP surface |
| Runtime deps | `zod` | `zod`, Brain at baf87dc | none in the host |

Types for every method, input, result and error code are in `contract/contract.ts` (no imports; copy it)
and `contract/contract.json` (JSON Schema 2020-12, `@chiselkit/calendar/contract.json`). Both are
generated, and CI fails when they drift from the source.

## Direct

```ts
import { calendarKit, emptyState, readCalendar } from "@chiselkit/calendar";

const inputs = { clockMs: Date.now(), seed: crypto.randomUUID(), timeZone: "UTC" };
let state = emptyState("America/Chicago");
const r = calendarKit.apply(state, [
  { op: "addCalendar", id: "team", calendar: { name: "Team" } },
  { op: "createEvent", uid: "standup", event: { cal: "team", start: "20270104T091500@America/Chicago", dur: "PT15M", title: "Stand-up", rrule: { freq: "WEEKLY", byday: ["MO", "TU", "WE", "TH", "FR"] } } },
], inputs);
if (!r.ok) throw new Error(r.code); // typed refusal; state is untouched
state = r.value.state; // r.value.changes: exact changes; r.value.previous: the inverse edits

const week = readCalendar(state, { read: "expand", window: { from: "20270104", to: "20270111" } });
```

- Edits are all or nothing. Store `state` (compact JSON, at most `LIMITS.maxStateBytes`) however you like.
  The same `clockMs` and `seed` always give the same result.
- Reads: `expand`, `freeBusy`, `findSlots` and `exportIcs` (paged). Agent helpers: `describe(state, budget)`,
  `trace` and `verifyIntegrity`.
- Nothing ever throws for bad input. Every refusal is `{ ok: false, code, message, details }` with a
  code from `ERROR_CODES`.

## Brain in your process

```ts
import { openNodeBrain } from "@chiselkit/brain/node";
import { calendarBackend, readCalendarAt } from "@chiselkit/calendar/brain";

const brain = openNodeBrain({ backend: calendarBackend, directory: "./data", timeZone: "UTC", now: Date.now, seed: () => crypto.randomUUID() });
await brain.create(ctx, { state: emptyState("America/Chicago") });
await brain.apply(ctx, { requestId: 1, edits: [...] });               // keyed: a retry returns the same receipt
await readCalendarAt(brain, ctx, { read: "findSlots", ... });         // domain reads go through the kit-owned entrypoint
```

`readCalendarAt` reads at any past `at` tx. `readCalendarAcross` adds busy time from up to
`maxBusySources` (16) other calendar artifacts. The `ctx` is Brain's `CallerContext`; Brain checks its
freshness, tenant and role.

## The hosted Worker

Build it with `npm run build:worker`. It writes `dist/worker/` (`calendar.mjs`, `wrangler.json`, the contract
and a manifest) and `dist/workerd/`, a local test artifact running the same bundle byte for byte. Bind it
from the host Worker:

```jsonc
"services": [{ "binding": "CALENDAR", "service": "chiselkit-calendar", "entrypoint": "Calendars" }]
```

```ts
import type { CalendarsContract } from "./contract"; // contract/contract.ts
const r = await (env.CALENDAR as CalendarsContract).findSlots(ctx, { required: ["mailto:sam@acme.example"], window: { from: "20270104", to: "20270109" }, duration: "PT30M" });
```

- **18 methods.** The Brain methods are `create`, `head`, `read`, `apply`, `revertTo`, `changesSince`, `describe`,
  `traceInstance` (Brain's `trace`; `trace` is a reserved Workers name), `verifyIntegrity`, `lastEdited`, `fork`
  and `destroy`. The reads are `expand`, `freeBusy`, `findSlots` (both with optional `sources`), `exportIcs` and `businessTime`.
  The last is `migrate`.
- **Every call** takes a fresh `CalendarContext`: `issuedAt` within −30 s/+5 s of the Worker clock, and the
  organization, canvas, artifact, actor and role. The artifact id selects the Durable Object; the first
  `create` pins the tenant.
- **Every answer** is `{ ok: true, value } | { ok: false, code, message, details? }`. Only
  `EngineUnavailable` (an overload, reset or exception) is retryable; retry it with the same `requestId`.
- **Not exposed:** `fetch` answers 404 on the default entrypoint and on `Calendars`. There are no routes,
  and `workers_dev` and `preview_urls` are off. Over RPC, `Calendars` answers exactly the 18 contract methods:
  nothing else is on its prototype chain, and no method hands a caller a Durable Object stub. The Durable
  Object's methods cannot be reached from the binding, and an artifact's object refuses Brain's tombstone
  registry, also when it was woken without a name. `npm run release:check` proves all of this against the
  built bundle in workerd, reading every export's prototype chain. Deploy 1.0.2 or later: 1.0.0 exposed
  internal helpers over RPC, and 1.0.1's registry gate had a gap for nameless objects
  ([RELEASES.md](../RELEASES.md)).
- **Limits:** inputs over `maxInputBytes` (4 MiB) are refused as `RequestTooLarge` before they reach an object.
  The largest realistic `.ics` import (1 MB) is a quarter of it. Everything else is in `LIMITS` and
  [limits.md](limits.md).

## Upgrades

The `engine` on every revision names the release (see [RELEASES.md](../RELEASES.md)). After a tzdb upgrade,
an existing calendar answers `EngineMismatch` with `details.reason: "older"` until it is moved. To move it,
call `migrate(ctx, { requestId })` on the Worker, or apply `details.migrate` as the first edit. Then
re-expand what you show. Never roll back to an older release.
