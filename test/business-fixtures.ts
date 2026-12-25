import type { WorkCalendar } from "../src/index.ts";

export const ics = (...events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//chiselkit//business test//EN", ...events, "END:VCALENDAR", ""].join("\r\n");
export const allDay = (uid: string, title: string, date: string, rule?: string) =>
  ["BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:20260101T000000Z", "DTSTART;VALUE=DATE:" + date, ...(rule ? ["RRULE:" + rule] : []), "SUMMARY:" + title, "TRANSP:TRANSPARENT", "END:VEVENT"].join("\r\n");

/**
 * A US holiday overlay shaped like a published holiday feed: fixed dates and nth-weekday rules as yearly
 * RRULEs, a recurring half-day closure on Christmas Eve, and a cancelled closure that must close nothing.
 */
export const US_HOLIDAYS = ics(
  allDay("new-year", "New Year's Day", "20260101", "FREQ=YEARLY"),
  allDay("mlk", "Martin Luther King Jr. Day", "20260119", "FREQ=YEARLY;BYMONTH=1;BYDAY=3MO"),
  allDay("memorial", "Memorial Day", "20260525", "FREQ=YEARLY;BYMONTH=5;BYDAY=-1MO"),
  allDay("independence", "Independence Day", "20260704", "FREQ=YEARLY"),
  allDay("labor", "Labor Day", "20260907", "FREQ=YEARLY;BYMONTH=9;BYDAY=1MO"),
  allDay("thanksgiving", "Thanksgiving", "20261126", "FREQ=YEARLY;BYMONTH=11;BYDAY=4TH"),
  allDay("christmas", "Christmas Day", "20261225", "FREQ=YEARLY"),
  ["BEGIN:VEVENT", "UID:xmas-eve", "DTSTAMP:20260101T000000Z", "DTSTART;TZID=America/Chicago:20261224T120000", "DTEND;TZID=America/Chicago:20261224T170000", "RRULE:FREQ=YEARLY", "SUMMARY:Christmas Eve (half day)", "END:VEVENT"].join("\r\n"),
  ["BEGIN:VEVENT", "UID:cancelled", "DTSTAMP:20260101T000000Z", "DTSTART;VALUE=DATE:20270104", "STATUS:CANCELLED", "SUMMARY:Cancelled closure", "END:VEVENT"].join("\r\n"),
);

export const chicago: WorkCalendar = { zone: "America/Chicago", ics: [US_HOLIDAYS] };
