// Shared by the MCP proofs (scripts/mcp/scenario.ts with the SDK client, scripts/mcp/transcript.ts raw):
// how to start the server binary reproducibly, and the synthetic calendar the scenario imports.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { at } from "../lib/common.ts";

export const SERVER = at("mcp", "server.ts");
/** 2027-03-01T00:00:00Z: the fixed Brain clock, so receipts, digests and DTSTAMPs reproduce. */
export const CLOCK_MS = Date.UTC(2027, 2, 1);
export const SEED = "mcp-proof";

export const dataDir = () => mkdtempSync(join(tmpdir(), "chiselkit-calendar-mcp-"));
export const serverArgs = (data: string) => [SERVER, "--data", data, "--time-zone", "America/Chicago", "--clock", String(CLOCK_MS), "--seed", SEED];
/** The server needs only PATH (for git) and the Brain checkout, if one is named. */
export const serverEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
  ...(process.env.CHISELKIT_BRAIN_DIR ? { CHISELKIT_BRAIN_DIR: process.env.CHISELKIT_BRAIN_DIR } : {}),
});

/** Synthetic: a daily 02:30 Chicago series that crosses the 2027-03-14 spring-forward gap, and a weekly Zoom sync. */
export const ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//ChiselKit//MCP proof//EN",
  "BEGIN:VEVENT",
  "UID:deploy-watch@acme.example",
  "DTSTAMP:20270101T000000Z",
  "DTSTART;TZID=America/Chicago:20270311T023000",
  "DURATION:PT30M",
  "RRULE:FREQ=DAILY;COUNT=7",
  "SUMMARY:Overnight deploy watch",
  "ORGANIZER:mailto:sam@acme.example",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:team-sync@acme.example",
  "DTSTAMP:20270101T000000Z",
  "DTSTART;TZID=America/Chicago:20270309T090000",
  "DTEND;TZID=America/Chicago:20270309T093000",
  "RRULE:FREQ=WEEKLY;BYDAY=TU",
  "SUMMARY:Team sync",
  "LOCATION:https://zoom.us/j/5550100200",
  "URL:https://zoom.us/j/5550100200",
  "ORGANIZER:mailto:sam@acme.example",
  "ATTENDEE;CN=Sam;PARTSTAT=ACCEPTED:mailto:sam@acme.example",
  "ATTENDEE;CN=Oliver;PARTSTAT=ACCEPTED:mailto:oliver@acme.example",
  "ATTENDEE;CN=Priya;PARTSTAT=ACCEPTED:mailto:priya@acme.example",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

const weekdays = ["MO", "TU", "WE", "TH", "FR"];
/** Working hours in three zones (Priya keeps an evening window for US mornings), a room, and a room booking. */
export const TEAM_EDITS = [
  { op: "setAvailability", owner: "mailto:sam@acme.example", availability: { zone: "America/Chicago", windows: [{ days: weekdays, from: "0900", to: "1700" }] } },
  { op: "setAvailability", owner: "mailto:oliver@acme.example", availability: { zone: "Europe/London", windows: [{ days: weekdays, from: "0900", to: "1700" }] } },
  { op: "setAvailability", owner: "mailto:priya@acme.example", availability: { zone: "Asia/Kolkata", windows: [{ days: weekdays, from: "1930", to: "2230" }] } },
  { op: "addResource", id: "room-hudson", resource: { name: "Hudson", kind: "room", capacity: 8 } },
  { op: "createEvent", uid: "hudson-av-check@acme.example", event: { cal: "team", start: "20270315T090000@America/Chicago", dur: "PT1H", title: "Hudson AV check", res: ["room-hudson"] } },
  { op: "addCalendar", id: "holidays", calendar: { name: "Office closures" } },
  { op: "createEvent", uid: "spring-closure@acme.example", event: { cal: "holidays", start: "20270319", title: "Spring office closure" } },
];
