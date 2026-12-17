# CanvasView integration note

How CanvasView would host calendars, in the same shape as the Sheet hosted sessions (M10–M12): private RPC,
one Durable Object per artifact, and CanvasView owning access. Nothing here is deployed. Deployment and the
CanvasView side are the CanvasView owner's work; this note is what the calendar side guarantees.

```mermaid
flowchart LR
  B[Browser · WebSocket] --> G[CanvasView gateway<br/>CanvasObjectDO]
  A[Agent · MCP] --> G
  G -->|Service Binding CALENDAR<br/>entrypoint Calendars| C[chiselkit-calendar Worker]
  C --> O[CalendarObject<br/>one SQLite DO per calendar artifact]
```

## Boundary

- **CanvasView owns access.** It authenticates the person or agent, keeps the canvas index (a friendly name →
  an opaque artifact id, the last broadcast tx and pending request ids) and issues a fresh `CalendarContext`
  for every call: version 1, `issuedAt`, organization, canvas, artifact, actor and role.
- **The calendar Worker owns correctness.** It validates every input against the contract and checks the
  context's freshness, tenant (pinned at `create`) and role. Viewers cannot write or migrate. It keeps the
  journal, receipts, history and limits. It has no HTTP surface (fetch is 404) and no routes.
- **Binding:** `{ binding: "CALENDAR", service: "chiselkit-calendar", entrypoint: "Calendars" }`. Types come
  from `contract/contract.ts`, and `dist/workerd/` runs the exact deploy bundle locally behind the same
  binding for CanvasView's own tests.

## Suggested tools (browser and MCP share one gateway path)

| Tool | Calendar call |
|---|---|
| `list_calendars` | the canvas index (CanvasView) |
| `create_calendar` | `create` with `emptyState(zone)`, or followed by an `importIcs` |
| `describe_calendar` | `describe({ budget })`: counts, calendars, resources and participants, sized for an agent's context |
| `read_calendar` | `expand` (a week or a month; pass `at` to pin a revision) |
| `free_busy`, `find_slots` | `freeBusy`, `findSlots`; `sources` adds busy time from up to 16 other calendar artifacts the caller may read, each with its own context |
| `edit_calendar` | preview, then `apply({ requestId, baseTx, edits })`; undo is `apply` of the returned `previous` |
| `trace_event` | `traceInstance`: which rule, RDATE or override produced an instance, or why it is missing |
| `check_calendar` | `verifyIntegrity`: double-booked rooms, dangling references |
| `import_ics`, `export_ics` | `apply` of `importIcs` (1 MB per call; split larger files); `exportIcs` pages served as a file, never in agent context |
| `what_if` | `fork` onto a scratch artifact, edit it, compare `findSlots`/`verifyIntegrity`, then `destroy` |

- **Preview** needs no extra service: the gateway can run the kit itself (`@chiselkit/calendar`, zod only) on
  the state from `read({ at })` and show the exact changes and affected windows. Then `apply` with
  `baseTx` = that `at`: a moved head returns `Conflict`, so preview again.
- **Live updates:** after each write, broadcast `{ tx, changes }`. A client that falls behind calls
  `changesSince`, and on `ChangesUnavailable` it reloads. Each event change carries an affected window, so
  a client re-expands only when the change touches the window it shows.
- **Retries:** only `EngineUnavailable` is retryable. Retry it with the same `requestId`, which returns the
  original receipt and never writes twice.

## Out of scope for the calendar (CanvasView connector layer)

Live Google, Outlook and CalDAV sync, OAuth, webhooks, and invitation email (iTIP). A connector
turns what it fetches into `importIcs` edits (`mode: "merge"` or `"replace"`) and sends from `exportIcs`.
Attendee PARTSTAT is data that the calendar stores; it sends nothing.

## Releases

Every revision carries `engine`. After a calendar release that changes tzdb, an artifact answers
`EngineMismatch` (`reason: "older"`) until it is moved. The gateway calls `migrate` (as `system`, or as the
manager who opened the calendar), then tells clients to re-expand. Roll forward only (RELEASES.md).

## Staging (not done; needs David's go-ahead)

Deploy `dist/worker` as `chiselkit-staging-calendar` (`wrangler deploy --env staging`) on the CanvasView
account, and bind it from a staging host Worker as above. Then run `proof/consumer`'s script through the
binding and tear it down afterwards. CanvasView's own routes and bindings are not touched.
