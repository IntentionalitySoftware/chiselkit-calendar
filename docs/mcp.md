# The local MCP server

`chiselkit-calendar-mcp` lets an agent use ChiselKit Calendar directly. It is a local
[Model Context Protocol](https://modelcontextprotocol.io) server that speaks stdio only. It has no HTTP
transport, opens no network listeners and does no authentication. Each calendar is a
[Brain](https://github.com/IntentionalitySoftware/chiselkit-brain) artifact stored in a local SQLite
directory, Brain's Node adapter, so every write is journaled with keyed retries, change sets, undo
(`revert_to`) and what-if forks. The server lives in `mcp/`, its own workspace package, so the
engine's only runtime dependency is still `zod`. Its own dependency is the official MCP TypeScript SDK
server package, `@modelcontextprotocol/server` 2.6.0 (Apache-2.0).

## Set it up

You need Node 24.12 or later and git. Brain is not on npm, so the server runs from a checkout of this
repository next to a Brain checkout at the pinned commit:

```sh
git clone https://github.com/IntentionalitySoftware/chiselkit-calendar.git
git clone https://github.com/IntentionalitySoftware/chiselkit-brain.git .pins/chiselkit-brain-baf87dc
git -C .pins/chiselkit-brain-baf87dc checkout baf87dc7f03f4ad0384c5f0c0fc371d75cf208ae
cd chiselkit-calendar
npm ci                          # links ../.pins/chiselkit-brain-baf87dc as @chiselkit/brain
node mcp/server.ts --help
```

If the Brain checkout lives elsewhere, run `CHISELKIT_BRAIN_DIR=/path/to/chiselkit-brain npm run brain:pin`
once to link it. When the checkout is missing, at another commit, or not linked, the server writes the
reason and the fix to stderr and exits 1 before it speaks MCP.

### Claude Code

```sh
claude mcp add chiselkit-calendar -- node /abs/path/chiselkit-calendar/mcp/server.ts --time-zone America/Chicago
```

### Claude Desktop

Add this to `claude_desktop_config.json`. Use an absolute path to Node 24 if the app's `PATH` has an
older one.

```json
{
  "mcpServers": {
    "chiselkit-calendar": {
      "command": "node",
      "args": ["/abs/path/chiselkit-calendar/mcp/server.ts", "--time-zone", "America/Chicago"]
    }
  }
}
```

## Options

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `--data DIR` | `CHISELKIT_CALENDAR_DATA` | see below | where calendars are stored |
| `--time-zone ZONE` | `CHISELKIT_CALENDAR_TIME_ZONE` | `UTC` | the host time zone Brain records with each write (an IANA name from the pinned tzdb) |
| `--clock MS` | `CHISELKIT_CALENDAR_CLOCK_MS` | the wall clock | a fixed Brain clock in epoch milliseconds, for reproducible runs |
| `--seed TEXT` | `CHISELKIT_CALENDAR_SEED` | random per write | a fixed Brain seed, for reproducible runs |

The server is the host. It reads the clock, or uses the fixed one, and passes it to Brain together with
the time zone option, as the inputs of every write. The engine itself never reads a clock or the host's
zone data. `.ics` export stamps DTSTAMP with the clock of the transaction it reads.

## Where data lives

The default data directory is `$XDG_DATA_HOME/chiselkit-calendar` when `XDG_DATA_HOME` is set,
`~/Library/Application Support/chiselkit-calendar` on macOS, and `~/.local/share/chiselkit-calendar`
everywhere else. It is created with mode 0700. It holds `owner.sqlite`, a lock that gives one server
exclusive use of the directory, plus one SQLite file per calendar and per tombstone, named by a SHA-256
of the calendar id. A second server on the same directory refuses to start. Back the directory up by
copying it while no server is running.

## Tools

Every tool except `create_calendar` and the business-day tools requires `calendar`, the id that `create_calendar` was given. Inputs
use the contract's Zod schemas (`contract/source.ts`), which `tools/list` advertises as JSON Schema.
Times are CalTime text: `YYYYMMDD`, `YYYYMMDDTHHMMSSZ` or `YYYYMMDDTHHMMSS@Zone`.

| Tool | Wraps | Notes |
|---|---|---|
| `create_calendar` | Brain `create` | `zone`, plus optional `cals` (sub-calendars by id). Events need a sub-calendar |
| `head` | `head` | current tx, digest, engine |
| `apply_edits` | `apply` | `requestId`, optional `baseTx` and `diffLimit`, `edits` |
| `import_ics` | `apply` with one `importIcs` edit | `cal`, `ics`, optional `mode` (`merge` or `replace`) |
| `export_ics` | `exportIcs` | paged by UID: pass the returned `tx` as `at` and `next` as `after` |
| `expand` | `expand` | instances with provenance |
| `free_busy` | `freeBusy` | optional `sources: [{ calendar, at? }]` add other calendars' busy time |
| `find_slots` | `findSlots` | same `sources` |
| `describe` | `describe` | `budget` in bytes |
| `trace_instance` | `trace` | `query: { uid, recurrenceId }` |
| `verify_integrity` | `verifyIntegrity` | |
| `changes_since` | `changesSince` | |
| `revert_to` | `revertTo` | `requestId`, `tx` |
| `fork` | `fork` | `requestId`, optional `at`, `target` (the new calendar id) |
| `is_business_day` | `businessTime` `isBusinessDay` | `date` |
| `add_business_days` | `addBusinessDays` | `date`, `days` (spreadsheet WORKDAY) |
| `business_days_between` | `businessDaysBetween` | `from`, `to`, `inclusive?` |
| `next_business_instant` | `nextBusinessInstant` | `instant`, `viewZone?` |
| `previous_business_instant` | `previousBusinessInstant` | `instant`, `viewZone?` |
| `add_working_time` | `addWorkingTime` | `instant`, `duration`, `viewZone?` |
| `working_time_between` | `workingTimeBetween` | `from`, `to` |
| `working_spans` | `workingSpans` | `window`, `viewZone?` |

The eight business-day tools take `work`, the kit's `WorkCalendar`: zone, windows, weekend, holidays and
`.ics` overlays ([business-days.md](business-days.md)). The kit names that field `calendar`, but in these
tools `calendar` is the stored calendar id, as everywhere else. `calendar` and `at` are optional here.
Without them the stateless function runs. With them the op runs as the `businessTime` read on that
calendar at that tx, so `work.owner` takes a person's stored working hours and `work.holidayCals` takes
stored sub-calendars as closures.

The tools that write take a `requestId`: a new positive integer for each distinct write. Retrying the
same write with the same `requestId` returns the first receipt, and reusing one for a different write
is refused with `RequestMismatch`. Every result is the contract's envelope, sent both as
`structuredContent` and as its JSON text. `{ ok: true, value }` is a normal result. A refusal is
`{ ok: false, code, message, details }` with `isError: true`, and its code is one of the contract's
error codes. An input that does not match its schema is refused with the code the engine would use:
`InvalidEdit` for `apply_edits` and `import_ics`, `InvalidQuery` for the reads, `InvalidRequest`
otherwise, each with up to eight `{ path, message }` issues. An unknown tool is a JSON-RPC error.

Not exposed: `read` (the raw state; `describe` and `export_ics` cover it), `lastEdited`, `destroy`
(an irreversible tombstone) and `migrate`. After a tzdb upgrade, an `EngineMismatch` refusal carries
`details.migrate`, the edit that moves the calendar on, which `apply_edits` applies. The tool registry
(`mcp/registry.ts`, `mcp/tools/index.ts`) takes further tool modules as one more list.

## Limits

Every published limit in `LIMITS` and the contract applies unchanged, and so do Brain's own. The server
adds two:

| Limit | Value | When it is exceeded |
|---|---:|---|
| tool input | 4 MiB of JSON (the hosted Worker's `maxInputBytes`) | `RequestTooLarge`, `details.limit` `"input"` |
| tool result | 4 MiB of JSON | `ResultTooLarge`, `details.limit` `"mcpResult"`: narrow the window or page the read |

The result cap exists because a result travels twice, as text and as `structuredContent`, inside the
SDK's 10 MB stdio frame. The largest realistic answers fit under it: a full `freeBusy` at 50,000
intervals is about 3.5 MB, and an `.ics` page is at most 1 MB. `tools/list` is about 64 KB, most of
it the edit schema of `apply_edits`.

## How it is checked

`npm run verify:brain` typechecks `mcp/` against the real Brain package and the SDK, then runs two
proofs against the server binary. Each writes a committed file, which must reproduce byte for byte:

- `scripts/mcp/scenario.ts` drives the server over stdio with the SDK client
  (`@modelcontextprotocol/client`), writing [proof/mcp/scenario.json](../proof/mcp/scenario.json). It
  covers initialize and `tools/list`, then a calendar created and an `.ics` imported, containing a daily
  02:30 Chicago series and a weekly sync with a Zoom URL. A week expanded across 14 March 2027 shows
  the 02:30 instance skipped ([D1](deviations.md#d1--nonexistent-local-times-spring-forward-gap)), and
  `trace_instance` says why. The scenario continues with `find_slots` for Chicago, London and Kolkata
  plus a room. Business-day steps use a stored owner's hours and closures, and stateless work calendars across the DST changes. Then come a move, a stale `baseTx` conflict and `revert_to`, followed by `changes_since`, a
  forked what-if and a paged export. Finally the server is restarted on the same data directory, which
  returns the same head, and a `revert_to` runs across the restart.
- `scripts/mcp/transcript.ts` speaks newline-delimited JSON-RPC to the server's stdin and stdout
  without the SDK, writing [proof/mcp/transcript.txt](../proof/mcp/transcript.txt). It requires every
  stdout byte to belong to a JSON-RPC message and the server to exit 0 when stdin closes. It also checks
  that, without a Brain checkout, the server refuses on stderr and exits 1.

Both use synthetic data, with a fixed clock and seed. Rerun them with `npm run proof:mcp`.
