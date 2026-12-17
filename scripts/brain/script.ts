// The realistic edit script the parity proof runs on every host: a team calendar with rooms, a Google-style
// import carrying Zoom/Meet URLs and a path-shaped UID, instance edits, two this-and-following splits, a
// recurrence change, a zone change, refusals, an atomic batch refusal, a diffLimit-truncated import and an undo.
import type { Edit } from "../../src/index.ts";

const CRLF = (lines: string[]) => lines.join("\r\n") + "\r\n";

/** A Google Calendar export with Zoom and Meet links, an override, an alarm, an all-day event and a path-shaped UID. */
export const GOOGLE_ICS = CRLF([
  "BEGIN:VCALENDAR",
  "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
  "VERSION:2.0",
  "CALSCALE:GREGORIAN",
  "METHOD:PUBLISH",
  "X-WR-CALNAME:Sam Rivera",
  "X-WR-TIMEZONE:America/New_York",
  "BEGIN:VEVENT",
  "DTSTART;TZID=America/New_York:20270105T110000",
  "DTEND;TZID=America/New_York:20270105T113000",
  "RRULE:FREQ=WEEKLY;BYDAY=TU",
  "DTSTAMP:20261210T150000Z",
  "ORGANIZER;CN=Sam Rivera:mailto:sam@acme.example",
  "UID:design-sync@acme.example",
  "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Alex Kim;X-NUM-GUESTS=0:mailto:alex@acme.example",
  "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Sam Rivera;X-NUM-GUESTS=0:mailto:sam@acme.example",
  "DESCRIPTION:Join Zoom Meeting\\nhttps://zoom.us/j/98765432100?pwd=abcDEF123\\n\\nMeeting ID: 987 6543 2100\\nPasscode: 4242",
  "LOCATION:https://zoom.us/j/98765432100?pwd=abcDEF123",
  "SEQUENCE:0",
  "STATUS:CONFIRMED",
  "SUMMARY:Design sync",
  "TRANSP:OPAQUE",
  "BEGIN:VALARM",
  "ACTION:DISPLAY",
  "DESCRIPTION:This is an event reminder",
  "TRIGGER:-P0DT0H10M0S",
  "END:VALARM",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART;TZID=America/New_York:20270119T140000",
  "DTEND;TZID=America/New_York:20270119T143000",
  "DTSTAMP:20261210T150000Z",
  "UID:design-sync@acme.example",
  "RECURRENCE-ID;TZID=America/New_York:20270119T110000",
  "SUMMARY:Design sync (moved for the offsite)",
  "LOCATION:https://zoom.us/j/98765432100?pwd=abcDEF123",
  "SEQUENCE:1",
  "STATUS:CONFIRMED",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART:20270112T170000Z",
  "DURATION:PT45M",
  "DTSTAMP:20261210T150000Z",
  "UID:/calendars/sam/vendor-call.ics",
  "SUMMARY:Vendor call",
  "LOCATION:https://meet.google.com/abc-defg-hij",
  "DESCRIPTION:/cc legal@acme.example before signing",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART;VALUE=DATE:20270201",
  "DTEND;VALUE=DATE:20270203",
  "DTSTAMP:20261210T150000Z",
  "UID:offsite-2027@acme.example",
  "SUMMARY:Team offsite",
  "LOCATION:Lakeside Lodge",
  "TRANSP:TRANSPARENT",
  "END:VEVENT",
  "END:VCALENDAR",
]);

/** A second export with 12 one-off events, imported with a small diffLimit. */
export const BULK_ICS = CRLF([
  "BEGIN:VCALENDAR",
  "PRODID:-//Apple Inc.//macOS 15.2//EN",
  "VERSION:2.0",
  ...Array.from({ length: 12 }, (_, i) => [
    "BEGIN:VEVENT",
    `UID:interview-${i + 1}@acme.example`,
    "DTSTAMP:20261210T150000Z",
    `DTSTART;TZID=America/Chicago:202702${String(8 + i).padStart(2, "0")}T130000`,
    `DTEND;TZID=America/Chicago:202702${String(8 + i).padStart(2, "0")}T140000`,
    `SUMMARY:Candidate interview ${i + 1}`,
    `LOCATION:https://zoom.us/j/55500${i}`,
    "ATTENDEE;CN=Alex Kim;PARTSTAT=ACCEPTED:mailto:alex@acme.example",
    "RESOURCES:room-b",
    "END:VEVENT",
  ]).flat(),
  "END:VCALENDAR",
]);

const C = "America/Chicago";
export type Step = { name: string; edits: Edit[]; diffLimit?: number; undo?: true };

export const STEPS: Step[] = [
  {
    name: "setup calendars, rooms and working hours",
    edits: [
      { op: "addCalendar", id: "team", calendar: { name: "Platform team", owner: "mailto:alex@acme.example", color: "#3366cc" } },
      { op: "addCalendar", id: "sam", calendar: { name: "Sam (imported)" } },
      { op: "addResource", id: "room-a", resource: { name: "Room A (4th floor)", kind: "room", capacity: 8, addr: "mailto:room-a@acme.example" } },
      { op: "addResource", id: "room-b", resource: { name: "Room B", kind: "room", capacity: 4 } },
      { op: "setAvailability", owner: "mailto:alex@acme.example", availability: { zone: C, windows: [{ days: ["MO", "TU", "WE", "TH", "FR"], from: "0900", to: "1700" }] } },
    ],
  },
  {
    name: "create the daily stand-up",
    edits: [
      {
        op: "createEvent",
        uid: "standup@acme.example",
        event: {
          cal: "team",
          start: `20270104T093000@${C}`,
          dur: "PT15M",
          title: "Stand-up",
          loc: "Room A",
          rrule: { freq: "WEEKLY", byday: ["MO", "TU", "WE", "TH", "FR"] },
          org: "mailto:alex@acme.example",
          att: [
            { addr: "mailto:alex@acme.example", cn: "Alex Kim", role: "CHAIR", ps: "ACCEPTED" },
            { addr: "mailto:jo@acme.example", cn: "Jo Park", ps: "ACCEPTED" },
          ],
          res: ["room-a"],
        },
      },
    ],
  },
  {
    name: "create a biweekly 1:1, a planning review with a Zoom link and an all-day deadline",
    edits: [
      { op: "createEvent", uid: "1on1-jo@acme.example", event: { cal: "team", start: `20270107T150000@${C}`, end: `20270107T153000@${C}`, title: "Alex / Jo 1:1", rrule: { freq: "WEEKLY", interval: 2, byday: ["TH"] }, att: [{ addr: "mailto:jo@acme.example", ps: "ACCEPTED" }], org: "mailto:alex@acme.example" } },
      { op: "createEvent", uid: "q1-review@acme.example", event: { cal: "team", start: `20270120T100000@${C}`, end: `20270120T113000@${C}`, title: "Q1 planning review", loc: "https://zoom.us/j/11122233344?pwd=Q1plan", desc: "Agenda: /docs/q1-plan.md", res: ["room-a"], org: "mailto:alex@acme.example" } },
      { op: "createEvent", uid: "deadline@acme.example", event: { cal: "team", start: "20270129", title: "Q1 plan due", transp: "TRANSPARENT" } },
    ],
  },
  { name: "import Sam's Google calendar (Zoom/Meet URLs, path-shaped UID)", edits: [{ op: "importIcs", cal: "sam", ics: GOOGLE_ICS }] },
  { name: "retitle one stand-up", edits: [{ op: "updateEvent", uid: "standup@acme.example", scope: "instance", recurrenceId: `20270115T093000@${C}`, patch: { title: "Stand-up + sprint demo", dur: "PT45M" } }] },
  { name: "move a stand-up out of the review's slot", edits: [{ op: "moveInstance", uid: "standup@acme.example", recurrenceId: `20270120T093000@${C}`, start: `20270120T120000@${C}` }] },
  { name: "cancel the stand-up on the offsite day", edits: [{ op: "cancelInstance", uid: "standup@acme.example", recurrenceId: `20270201T093000@${C}` }] },
  { name: "this and following: stand-up moves to 09:00 from March", edits: [{ op: "updateEvent", uid: "standup@acme.example", scope: "thisAndFollowing", recurrenceId: `20270301T093000@${C}`, patch: { start: `20270301T090000@${C}` } }] },
  { name: "this and following on the tail: new room from April", edits: [{ op: "updateEvent", uid: "standup@acme.example_R20270301T093000", scope: "thisAndFollowing", recurrenceId: `20270405T090000@${C}`, patch: { loc: "Room B", res: ["room-b"] } }] },
  { name: "series edit on the imported design sync (propagates to the override)", edits: [{ op: "updateEvent", uid: "design-sync@acme.example", scope: "series", patch: { loc: "https://zoom.us/j/98765432100?pwd=newPass77", desc: null } }] },
  { name: "end the 1:1 after ten meetings", edits: [{ op: "setRecurrence", uid: "1on1-jo@acme.example", rrule: { freq: "WEEKLY", interval: 2, byday: ["TH"], count: 10 } }] },
  { name: "refused: duplicate UID", edits: [{ op: "createEvent", uid: "q1-review@acme.example", event: { cal: "team", start: `20270121T100000@${C}`, title: "dup" } }] },
  { name: "refused: move a cancelled instance", edits: [{ op: "moveInstance", uid: "standup@acme.example", recurrenceId: `20270201T093000@${C}`, start: `20270201T100000@${C}` }] },
  { name: "refused: unknown room", edits: [{ op: "createEvent", uid: "x@acme.example", event: { cal: "team", start: `20270122T100000@${C}`, res: ["room-z"] } }] },
  { name: "refused: malformed .ics", edits: [{ op: "importIcs", cal: "sam", ics: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:broken\r\nEND:VCALENDAR\r\n" }] },
  {
    name: "refused atomically: a valid edit then an unknown event",
    edits: [
      { op: "updateEvent", uid: "q1-review@acme.example", scope: "series", patch: { title: "should not stick" } },
      { op: "deleteEvent", uid: "no-such@acme.example" },
    ],
  },
  { name: "import interviews with diffLimit 3 (truncated response, full retained changes)", edits: [{ op: "importIcs", cal: "team", ics: BULK_ICS }], diffLimit: 3 },
  { name: "double-book Room B with the April stand-up", edits: [{ op: "createEvent", uid: "ops-review@acme.example", event: { cal: "team", start: `20270407T090000@${C}`, dur: "PT1H", title: "Ops review", res: ["room-b"], org: "mailto:alex@acme.example" } }] },
  { name: "calendar zone to New York (moves floating and all-day placement)", edits: [{ op: "setCalendarZone", zone: "America/New_York" }] },
  { name: "delete the deadline", edits: [{ op: "deleteEvent", uid: "deadline@acme.example" }] },
  { name: "undo the delete with the returned inverse", edits: [], undo: true },
];
