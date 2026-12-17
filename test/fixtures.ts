import type { Edit, Event, State } from "../src/index.ts";
import { TZDB_VERSION } from "../src/index.ts";

export const weekly: Event = {
  cal: "work",
  start: "20270104T093000@America/Chicago",
  dur: "PT30M",
  title: "Team stand-up",
  loc: "Room 4B",
  rrule: { freq: "WEEKLY", byday: ["MO", "WE", "FR"] },
  exdate: ["20270315T093000@America/Chicago"],
  org: "mailto:lead@example.com",
  att: [
    { addr: "mailto:lead@example.com", cn: "Lead", role: "CHAIR", ps: "ACCEPTED" },
    { addr: "mailto:dev@example.com", ps: "NEEDS-ACTION", rsvp: true },
  ],
  res: ["room-4b"],
  ov: {
    "20270322T093000@America/Chicago": { start: "20270322T100000@America/Chicago", title: "Team stand-up (late)" },
  },
  x: ["BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM", "X-GOOGLE-CONFERENCE:meet.google.com/abc-defg-hij"],
};

export const state: State = {
  v: 1,
  tzdb: TZDB_VERSION,
  zone: "America/Chicago",
  cals: { work: { name: "Work", owner: "mailto:lead@example.com" } },
  events: { "standup-1@example.com": weekly },
  res: { "room-4b": { name: "Room 4B", kind: "room", capacity: 8 } },
  avail: {
    "mailto:lead@example.com": { zone: "America/Chicago", windows: [{ days: ["MO", "TU", "WE", "TH", "FR"], from: "0900", to: "1700" }] },
  },
};

/** One valid example of every edit in the vocabulary. */
export const edits: Edit[] = [
  { op: "addCalendar", id: "home", calendar: { name: "Home" } },
  { op: "createEvent", uid: "dentist@example.com", event: { cal: "home", start: "20270210T150000@America/Chicago", end: "20270210T160000@America/Chicago", title: "Dentist" } },
  { op: "updateEvent", uid: "standup-1@example.com", scope: "series", patch: { loc: "Room 5A", desc: null } },
  { op: "updateEvent", uid: "standup-1@example.com", scope: "instance", recurrenceId: "20270118T093000@America/Chicago", patch: { title: "Stand-up (demo day)" } },
  { op: "updateEvent", uid: "standup-1@example.com", scope: "thisAndFollowing", recurrenceId: "20270301T093000@America/Chicago", patch: { start: "20270301T091500@America/Chicago" } },
  { op: "moveInstance", uid: "standup-1@example.com", recurrenceId: "20270125T093000@America/Chicago", start: "20270125T110000@America/Chicago" },
  { op: "cancelInstance", uid: "standup-1@example.com", recurrenceId: "20270201T093000@America/Chicago" },
  { op: "deleteEvent", uid: "dentist@example.com" },
  { op: "setRecurrence", uid: "standup-1@example.com", rrule: { freq: "WEEKLY", byday: ["MO", "TH"], until: "20271231T235959Z" } },
  { op: "setAvailability", owner: "mailto:dev@example.com", availability: { zone: "Europe/London", windows: [{ days: ["MO", "TU"], from: "0800", to: "1600" }] } },
  { op: "addResource", id: "projector-1", resource: { name: "Projector", kind: "equipment" } },
  { op: "importIcs", cal: "home", ics: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//x//y//EN\r\nEND:VCALENDAR\r\n", mode: "merge" },
  { op: "setCalendarZone", zone: "Europe/Paris" },
  { op: "restore", events: { "dentist@example.com": null } },
  { op: "restore", tzdb: "2026e" },
  { op: "migrate", tzdb: TZDB_VERSION },
];
