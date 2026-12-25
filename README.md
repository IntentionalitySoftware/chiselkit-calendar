# ChiselKit Calendar

Find 45 minutes in the week of 15 March 2027 for Maya in Chicago, Oliver in London and Priya in Kolkata, in whichever of two meeting rooms is free. It sounds like a loop over a few calendars. It isn't, for two reasons:

- **The clocks move.** Chicago springs forward on 14 March. Kolkata never changes its clocks, and London waits until 28 March. Before the change, Maya's 08:00 start is 14:00 UTC, the moment Priya's working day ends, so the three days don't overlap at all. After it, they share exactly one hour: 08:00–09:00 in Chicago.
- **Some times don't exist.** The team's weekly backup runs on Sundays at 02:30 Chicago time. On 14 March the clock jumps from 02:00 to 03:00, so there is no 02:30. Popular libraries such as python-dateutil shift that instance to 03:30 and count it. RFC 5545 says to skip it, and so does this engine.

`@chiselkit/calendar` is a headless TypeScript engine for exactly this kind of question. You give it a calendar state and a query. It answers from its own pinned copy of the IANA time-zone database, never from the host's, so the same state and inputs give the same bytes in Node and in Cloudflare Workers. It is built to be driven by an agent as much as by an app: every edit returns its exact changes and an inverse, every refusal is a typed error code, and any instance can explain which rule produced it, or why it is missing.

For the meeting above, it answers 08:15–09:00 Chicago time each weekday (13:15Z; the 08:00 stand-up takes the first quarter-hour). It chooses Room B on Monday, because Room A is booked then. For the week of 8 March it returns nothing, and its `searched` breakdown shows how many candidate starts each person ruled out. The script that produces those answers is [below](#try-it).

## Status: v1.0.2

The engine id is `chiselkit-calendar/1.0.2 state/1 tzdb/2026f brain/baf87dc`. Every revision carries it, so a host can tell which package, state format, tzdb release and Brain commit wrote a calendar.

> **Security: deploy 1.0.2 or later only.** 1.0.0 must never be deployed: its hosted Worker exposed internal helpers over RPC. 1.0.1 is superseded: its tombstone-registry gate had a gap for Durable Objects woken without a name. Never run 1.0.2 on a Brain older than `baf87dc`. Releases are forward only. [RELEASES.md](RELEASES.md) has the details and is the source of truth.

The package is not published to npm (`package.json` is `private`). You build it from this repository, as shown below. The hosted Worker is not deployed by this repository either. The 1.0.0 Worker ran once on a Cloudflare staging account, where the RPC finding fixed in 1.0.1 was confirmed, and was then torn down ([proof/staging/README.md](proof/staging/README.md)).

## What works today

- **Recurrence (RFC 5545).** RRULE with every FREQ and BY-part, BYSETPOS and WKST, plus RDATE, EXDATE and RECURRENCE-ID overrides, including `RANGE=THISANDFUTURE`. `expand` is lazy, and each instance records its source. "This and following" edits split a series into a head and a tail whose instances together are exactly the original's.
- **Time zones.** A compiled table of IANA tzdb **2026f**, rebuilt from SHA-256-pinned tarballs and checked byte for byte in CI. The engine never reads `Intl` or ICU zone data. The DST rules are explicit:
  - a recurring instance whose local time falls in a spring-forward gap is skipped and does not count toward COUNT (strict RFC 5545 §3.3.10);
  - a single event or RDATE at a nonexistent time keeps the offset from before the gap (§3.3.5);
  - an ambiguous fall-back time is the first occurrence.

  Each of these choices is recorded, with its reason, in the [deviation register](docs/deviations.md).
- **`.ics` import and export.** Imports RFC 5545/7953 files shaped like Google, Outlook and Apple exports. Windows and custom VTIMEZONEs are mapped to IANA zones by matching their rules against tzdb. Properties the engine doesn't model, such as alarms and X- properties, are kept as raw lines and exported again. Export is deterministic and paged, generates its VTIMEZONEs from tzdb, and is byte-exact through export → import → export.
- **Free/busy and slot finding.** `freeBusy` reports BUSY and BUSY-TENTATIVE intervals and the time outside weekly working hours (the RFC 7953 VAVAILABILITY shape). `findSlots` takes required and optional people, rooms and room pools, buffers, daily bounds, a step, preferred ranges and external busy time. Its ranking is deterministic, and each result says why it was chosen.
- **Business days and working time.** `addBusinessDays` (spreadsheet WORKDAY counting), `businessDaysBetween` (numpy `busday_count`, or NETWORKDAYS with `inclusive`), `isBusinessDay`, `next`/`previousBusinessInstant`, `addWorkingTime`, `workingTimeBetween` and `workingSpans`. They work from weekly wall-clock hours in any IANA zone, with a weekend mask, explicit holidays, and holiday or closure `.ics` overlays: yearly and nth-weekday rules are expanded, and half-day closures count. Ten business days after Friday 18 December 2026 in Chicago, skipping Christmas and New Year's Day, is Tuesday 5 January 2027. They are stateless functions, and they are also the `businessTime` read on a stored calendar, which can use an owner's working hours and stored holiday calendars. Checked against numpy `busday_offset`/`busday_count` on 4,000 seeded cases. See [docs/business-days.md](docs/business-days.md).
- **Semantic edits.** `createEvent`, `updateEvent` (instance, this-and-following or series), `moveInstance`, `cancelInstance`, `setRecurrence`, `setAvailability`, `importIcs` and more. A batch applies all or nothing. The result carries the exact changes, each with the UTC window it affects, and `previous`, the inverse edits that undo it. Agents also get `describe` (a summary sized to a byte budget), `trace` and `verifyIntegrity` (double-booked rooms, dangling references).
- **The Brain binding (optional).** `@chiselkit/calendar/brain` runs the engine on [ChiselKit Brain](https://github.com/IntentionalitySoftware/chiselkit-brain) at `baf87dc` or later. Brain adds a journal, keyed retries, change sets through `changesSince`, `revertTo`, `fork` for what-ifs, reads at any past transaction, and busy time drawn from other calendars (`readCalendarAcross`).
- **A private Cloudflare Worker.** `npm run build:worker` builds a Worker whose `Calendars` entrypoint answers exactly the 18 contract methods over a Service Binding. Each calendar gets its own SQLite Durable Object. There is no HTTP surface: every `fetch` returns 404. A release check proves the RPC surface against the built bundle in workerd.

- **A local MCP server for agents.** `node mcp/server.ts` runs a stdio-only [Model Context Protocol](https://modelcontextprotocol.io) server with 22 tools: create, `.ics` import and export, edits, expand, free/busy, slot finding, describe, trace, integrity, change sets, revert, fork and the eight business-day operations. It stores calendars with Brain's Node SQLite adapter. Setup, a Claude Desktop and Claude Code config, and its limits are in [docs/mcp.md](docs/mcp.md).

The direct kit, Brain in your process and the hosted Worker give identical answers. [docs/hosting.md](docs/hosting.md) compares the three, and [docs/canvasview.md](docs/canvasview.md) shows how CanvasView would host calendars.

## Try it

You need Node 24.12 or later. Build the package from a clone, then install the tarball into any project:

```sh
git clone https://github.com/IntentionalitySoftware/chiselkit-calendar.git
cd chiselkit-calendar
npm ci
npm pack                       # builds dist/pkg and writes chiselkit-calendar-1.0.2.tgz

mkdir ../calendar-demo && cd ../calendar-demo
npm init -y
npm install ../chiselkit-calendar/chiselkit-calendar-1.0.2.tgz   # also installs zod, the only runtime dependency
```

Save this as `schedule.mjs` and run `node schedule.mjs`. It is the example from the top of this page:

```js
import { calendarKit, emptyState, readCalendar, trace } from "@chiselkit/calendar";

const ok = (r) => { if (!r.ok) throw new Error(`${r.code}: ${r.message}`); return r.value; };
const inputs = { clockMs: Date.UTC(2027, 2, 1), seed: "demo", timeZone: "UTC" };
const maya = "mailto:maya@example.com", oliver = "mailto:oliver@example.com", priya = "mailto:priya@example.com";
const weekdays = ["MO", "TU", "WE", "TH", "FR"];
const hours = (zone, from, to) => ({ zone, windows: [{ days: weekdays, from, to }] });

const { state } = ok(calendarKit.apply(emptyState("America/Chicago"), [
  { op: "addCalendar", id: "team", calendar: { name: "Team", owner: maya } },
  { op: "addCalendar", id: "rooms", calendar: { name: "Room bookings" } },
  { op: "addResource", id: "room-a", resource: { name: "Room A", kind: "room" } },
  { op: "addResource", id: "room-b", resource: { name: "Room B", kind: "room" } },
  { op: "setAvailability", owner: maya, availability: hours("America/Chicago", "0800", "1700") },
  { op: "setAvailability", owner: oliver, availability: hours("Europe/London", "0900", "1730") },
  { op: "setAvailability", owner: priya, availability: hours("Asia/Kolkata", "1000", "1930") },
  { op: "createEvent", uid: "backup", event: { cal: "team", start: "20270307T023000@America/Chicago", dur: "PT1H", title: "Backup", rrule: { freq: "WEEKLY" } } },
  { op: "createEvent", uid: "standup", event: { cal: "team", start: "20270301T080000@America/Chicago", dur: "PT15M", title: "Stand-up", rrule: { freq: "WEEKLY", byday: weekdays } } },
  { op: "createEvent", uid: "board-prep", event: { cal: "rooms", start: "20270315T080000@America/Chicago", dur: "PT1H", title: "Board prep", res: ["room-a"] } },
], inputs));

// The Sunday 02:30 backup skips 14 March, the day Chicago jumps from 02:00 to 03:00.
const march = ok(readCalendar(state, { read: "expand", window: { from: "20270301", to: "20270401" }, uids: ["backup"] }));
console.log(march.instances.map((i) => i.start));
console.log(ok(trace(state, { uid: "backup", recurrenceId: "20270314T023000@America/Chicago" })).reason);

// 45 minutes for all three people, in whichever room is free.
const meeting = { read: "findSlots", duration: "PT45M", required: [maya, oliver, priya], resources: [{ anyOf: ["room-a", "room-b"] }], maxResults: 3 };
const after = ok(readCalendar(state, { ...meeting, window: { from: "20270315", to: "20270320" } }));
for (const slot of after.results) console.log(slot.local.start, slot.start, slot.resources[0].id);

const before = ok(readCalendar(state, { ...meeting, window: { from: "20270308", to: "20270313" } }));
console.log(before.count, before.searched.blocked.map((b) => `${b.who}: ${b.unavailable} unavailable`));
```

It prints:

```text
[
  '20270307T023000@America/Chicago',
  '20270321T023000@America/Chicago',
  '20270328T023000@America/Chicago'
]
nonexistentLocalTime
20270315T081500@America/Chicago 20270315T131500Z room-b
20270316T081500@America/Chicago 20270316T131500Z room-a
20270317T081500@America/Chicago 20270317T131500Z room-a
0 [
  'mailto:maya@example.com: 298 unavailable',
  'mailto:oliver@example.com: 318 unavailable',
  'mailto:priya@example.com: 304 unavailable'
]
```

Edits are values too. Add `canonicalJson` to the import, then append this to the script. From 22 March the stand-up moves to 08:30, the edit is undone, and the calendar is exported:

```js
const moved = ok(calendarKit.apply(state, [
  { op: "updateEvent", uid: "standup", scope: "thisAndFollowing", recurrenceId: "20270322T080000@America/Chicago", patch: { start: "20270322T083000@America/Chicago" } },
], inputs));
for (const c of moved.changes) console.log(c.kind, c.uid, c.change, c.window);

const undone = ok(calendarKit.apply(moved.state, moved.previous, inputs));
console.log(canonicalJson(undone.state) === canonicalJson(state));

const ics = ok(readCalendar(moved.state, { read: "exportIcs", cal: "team" }, { clockMs: inputs.clockMs }));
console.log(ics.events, ics.ics.split("\r\n").filter((line) => line.includes("standup")));
```

```text
event standup updated { from: '20270301T140000Z', to: null }
event standup_R20270322T080000 created { from: '20270322T133000Z', to: null }
true
3 [
  'UID:standup',
  'UID:standup_R20270322T080000',
  'RELATED-TO;RELTYPE=SIBLING:standup'
]
```

The split ends the original series the second before 22 March's instance and starts a linked tail series, as calendar clients do. Undo is an ordinary edit. To run the engine with history and undo stored for you, or behind a Service Binding, see [docs/hosting.md](docs/hosting.md). Every edit, read, change and error code is specified in [docs/contract.md](docs/contract.md), and `contract/contract.ts` holds the generated types for the 18 hosted methods and 35 error codes.

## Limits

These are published in `LIMITS` (`src/limits.ts`) and the generated contract. Going over one is a typed refusal that names the limit, never a crash.

| Limit | Value | When it is exceeded |
|---|---:|---|
| `maxStateBytes` | 3 MiB of canonical JSON | an edit is refused with `CalendarTooLarge`, leaving 1 MiB of headroom under Brain's 4 MiB state cap |
| `maxEvents` | 4,000 series | `CalendarTooLarge`. A typical calendar at this limit is about 2.5 MB; attendee-heavy ones hit the byte limit near 1,600 |
| `maxIcsBytes` | 1,000,000 bytes per import | `IcsTooLarge`. That is about 900–1,550 realistic series, so split bigger files; export pages always fit |
| `maxInstancesPerQuery` | 20,000 | `TooManyInstances` |
| `freeBusy` | 366 days, 50,000 intervals | `QueryTooLarge` |
| `findSlots` | 92-day window, 100 results, steps of at least 5 minutes | `QueryTooLarge` |
| participants per query | 64 people and resources | `QueryTooLarge` |
| busy sources | 16 other calendars | `QueryTooLarge` |
| `businessTime` | 5,000 business days per move, 20-year searches and counts, 10,000 holidays, 16 overlays totalling 1 MB | `QueryTooLarge`, `IcsTooLarge` |
| hosted Worker input | 4 MiB | `RequestTooLarge` |

Each event also has guards (1,000 overrides, 1,000 RDATE/EXDATE values, 500 attendees). The measurements behind these numbers are in [docs/limits.md](docs/limits.md).

## How it is checked

The engine is not trusted on its own word:

- **A differential oracle.** A locked Python oracle (python-dateutil 4.0.0, icalendar 7.3.3, recurring-ical-events 3.10.3, run through `uv`) produced the expected outputs. The engine shows zero unexplained differences on the 43 RFC 5545 examples, 2,066 expansions around zone transitions, and 5,200 generated rules plus 800 generated sets. Every intentional difference is a numbered entry in the [deviation register](docs/deviations.md), with the reason and who decided it.
- **Time.** All 83,352 oracle resolution points are checked in every disambiguation mode. Every offset change from 1900 to 2100 in every zone is checked against a second, independent `zic` build.
- **Scheduling.** 400 seeded scenarios around DST days in Chicago, London, Kolkata, New York and Lord Howe compare each `findSlots` and `freeBusy` answer with a minute-by-minute brute force.
- **`.ics`.** icalendar must judge every export semantically equal to the original file. Export → import → export must be byte-exact.
- **Hosts.** Node and a workerd isolate give byte-identical answers to 240 seeded free/busy and slot queries. The Brain proofs run one realistic 21-step edit script on the plain kit, Node SQLite and the Worker and require identical results. They also cover restart and replay, retries, conflicts, `changesSince`, `revertTo` and `fork`.

The `.ics` corpus and size profiles are synthetic, shaped after Google, Outlook and Apple exports, because no licence-clean real exports were available. To run the gates yourself:

```sh
npm run verify        # needs uv, make, a C compiler and network access to data.iana.org
npm run verify:brain  # needs a chiselkit-brain checkout at baf87dc, found via CHISELKIT_BRAIN_DIR
```

CI runs both on every pull request.

## Out of scope

- **No live sync, OAuth or invitations.** There is no Google, Outlook or CalDAV sync, no OAuth, no webhooks and no invitation email (iTIP). Attendee responses are stored as data, and the engine sends nothing. A connector layer turns what it fetches into `importIcs` edits and sends from `exportIcs`.
- **No project scheduling.** Task dependencies and critical paths belong to [ChiselKit Plan](https://github.com/IntentionalitySoftware/chiselkit-plan).
- **Known gaps** are listed in the [deviation register](docs/deviations.md#known-gaps-realism-rule-listed-not-gated), for example non-UTF-8 `.ics` files, non-Gregorian RSCALE and leap seconds.

## Where to read next

| Document | For |
|---|---|
| [docs/contract.md](docs/contract.md) | the state format, every edit, read and error, and DST and `.ics` behaviour in detail |
| [docs/business-days.md](docs/business-days.md) | business-day and working-time functions, holiday overlays and their rules |
| [docs/hosting.md](docs/hosting.md) | choosing between the direct kit, Brain in your process and the hosted Worker |
| [docs/mcp.md](docs/mcp.md) | running the local stdio MCP server so an agent can use calendars directly |
| [docs/canvasview.md](docs/canvasview.md) | how CanvasView would host calendars, and the boundary between the two |
| [RELEASES.md](RELEASES.md) | engine ids, security fixes, rollback rules and the tzdb upgrade procedure |
| [docs/deviations.md](docs/deviations.md) | every place the engine chooses between RFC readings or departs from the oracle |
| [docs/limits.md](docs/limits.md) | the size and performance measurements behind the limits |

The source is in `src/` (the engine; its only runtime dependency is `zod`), `worker/` (the hosted Worker), `contract/` (the generated contract), `tzdb/` (the pin), `oracle/`, `vectors/` and `expected/` (the oracle and its locked outputs), and `proof/` (the committed results of the Brain, consumer, release and staging proofs).

## Licence

Licensed under either the [MIT licence](LICENSE-MIT) or the [Apache License, Version 2.0](LICENSE-APACHE), at your option (`MIT OR Apache-2.0`). The oracle's Python packages (recurring-ical-events is LGPL) are used only as an external test tool and are not part of the package.

---

## ChiselKit

ChiselKit is a family of headless, deterministic document and tool engines built for both AI agents and people:

- [ChiselKit Brain](https://github.com/IntentionalitySoftware/chiselkit-brain) — Optional TypeScript runtime for journals, snapshots, undo, and external jobs.
- [ChiselKit Calendar](https://github.com/IntentionalitySoftware/chiselkit-calendar) — Headless RFC 5545 calendar, recurrence, time-zone, and slot-finding engine.
- [ChiselKit Deck](https://github.com/IntentionalitySoftware/chiselkit-deck) — Early prototypes for measured-fit slide layouts and editable PPTX/PDF export.
- [ChiselKit Diagram](https://github.com/IntentionalitySoftware/chiselkit-diagram) — Feasibility research and plan for semantic graph editing and layout.
- [ChiselKit Doc](https://github.com/IntentionalitySoftware/chiselkit-doc) — Headless Word and Markdown review engine with proposals and replay.
- [ChiselKit Ledger](https://github.com/IntentionalitySoftware/chiselkit-ledger) — Phase 0 contract and verified fixtures for double-entry accounting.
- [ChiselKit Plan](https://github.com/IntentionalitySoftware/chiselkit-plan) — Stage 0 specification and verified reference for project scheduling.
- [ChiselKit Sheet](https://github.com/IntentionalitySoftware/chiselkit-sheet) — Headless Rust/WASM spreadsheet engine compatible with Excel formulas.
- [ChiselKit Video](https://github.com/IntentionalitySoftware/chiselkit-video) — Headless timeline editor prototype with deterministic render planning.
