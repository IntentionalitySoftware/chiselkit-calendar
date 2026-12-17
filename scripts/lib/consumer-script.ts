// The one script the standalone consumer proof (scripts/consumer.ts, the packed package with no Brain) and
// the hosted comparison (scripts/brain/consumer-hosted.ts, Node SQLite and the hosted Worker) both run:
// create a calendar, apply semantic edits (including an .ics import, a this-and-following split and a
// typed refusal), then expand, freeBusy, findSlots and exportIcs, and an .ics round trip.
import { GOOGLE_ICS } from "../brain/script.ts";

const C = "America/Chicago";
export const CONSUMER_SCRIPT = {
  zone: C,
  inputs: { clockMs: Date.UTC(2026, 11, 16, 12), seed: "calendar-proof", timeZone: "UTC" },
  steps: [
    {
      name: "calendars, rooms and working hours",
      edits: [
        { op: "addCalendar", id: "team", calendar: { name: "Platform team", owner: "mailto:alex@acme.example" } },
        { op: "addCalendar", id: "sam", calendar: { name: "Sam (imported)", owner: "mailto:sam@acme.example" } },
        { op: "addResource", id: "room-a", resource: { name: "Room A", kind: "room", capacity: 8 } },
        { op: "addResource", id: "room-b", resource: { name: "Room B", kind: "room", capacity: 4 } },
        { op: "setAvailability", owner: "mailto:alex@acme.example", availability: { zone: C, windows: [{ days: ["MO", "TU", "WE", "TH", "FR"], from: "0900", to: "1700" }] } },
        { op: "setAvailability", owner: "mailto:jo@acme.example", availability: { zone: "Europe/London", windows: [{ days: ["MO", "TU", "WE", "TH", "FR"], from: "0900", to: "1800" }] } },
      ],
    },
    {
      name: "a weekday stand-up and a weekly planning review",
      edits: [
        { op: "createEvent", uid: "standup@acme.example", event: { cal: "team", start: `20270104T093000@${C}`, dur: "PT15M", title: "Stand-up", rrule: { freq: "WEEKLY", byday: ["MO", "TU", "WE", "TH", "FR"] }, att: [{ addr: "mailto:alex@acme.example", ps: "ACCEPTED" }, { addr: "mailto:jo@acme.example", ps: "ACCEPTED" }], res: ["room-a"] } },
        { op: "createEvent", uid: "planning@acme.example", event: { cal: "team", start: `20270107T140000@${C}`, dur: "PT1H", title: "Planning review", loc: "https://zoom.us/j/95550001111", rrule: { freq: "WEEKLY", byday: ["TH"], count: 12 }, att: [{ addr: "mailto:alex@acme.example" }, { addr: "mailto:jo@acme.example", ps: "TENTATIVE" }, { addr: "mailto:sam@acme.example" }] } },
      ],
    },
    { name: "import Sam's Google calendar", edits: [{ op: "importIcs", cal: "sam", ics: GOOGLE_ICS }] },
    { name: "retitle one stand-up", edits: [{ op: "updateEvent", uid: "standup@acme.example", scope: "instance", recurrenceId: `20270115T093000@${C}`, patch: { title: "Stand-up + demo", dur: "PT30M" } }] },
    { name: "stand-up moves to 09:00 from March (this and following)", edits: [{ op: "updateEvent", uid: "standup@acme.example", scope: "thisAndFollowing", recurrenceId: `20270301T093000@${C}`, patch: { start: `20270301T090000@${C}` } }] },
    { name: "move one planning review", edits: [{ op: "moveInstance", uid: "planning@acme.example", recurrenceId: `20270121T140000@${C}`, start: `20270121T160000@${C}` }] },
    { name: "refused: unknown room", edits: [{ op: "createEvent", uid: "x@acme.example", event: { cal: "team", start: `20270122T100000@${C}`, res: ["room-z"] } }] },
  ],
  reads: [
    { read: "expand", window: { from: `20270118T000000@${C}`, to: `20270125T000000@${C}` } },
    { read: "freeBusy", who: ["mailto:alex@acme.example", "mailto:jo@acme.example", "room-a"], window: { from: `20270118T000000@${C}`, to: `20270125T000000@${C}` } },
    { read: "findSlots", window: { from: `20270118T000000@${C}`, to: `20270123T000000@${C}` }, duration: "PT1H", required: ["mailto:alex@acme.example"], optional: ["mailto:jo@acme.example", "mailto:sam@acme.example"], resources: [{ anyOf: ["room-b", "room-a"] }], bufferAfter: "PT10M", maxResults: 5 },
    { read: "exportIcs", cal: "team" },
  ],
  /** Export this calendar, import the text into a fresh calendar of the same name, export again: the two texts must be equal. */
  roundTrip: { cal: "team" },
} as const;
