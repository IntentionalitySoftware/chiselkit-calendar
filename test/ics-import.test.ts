import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { LIMITS, canonicalBytes, canonicalJson, emptyState, exportIcs, importIcs, parseIcs, type State } from "../src/index.ts";

const CLOCK = Date.UTC(2026, 11, 16, 12);
const cal = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...lines, "END:VCALENDAR", ""].join("\r\n");
const ev = (uid: string, ...lines: string[]) => ["BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20260101T000000Z", ...lines, "END:VEVENT"];
function base(): State {
  const s = emptyState("America/Chicago");
  s.cals.work = { name: "Work" };
  s.cals.home = { name: "Home" };
  return s;
}
function ok(state: State, ics: string, mode?: "merge" | "replace") {
  const r = importIcs(state, { cal: "work", ics, ...(mode ? { mode } : {}) }, { clockMs: CLOCK });
  if (!r.ok) assert.fail(`${r.code}: ${r.message} ${JSON.stringify(r.details)}`);
  return r.value;
}
function refused(ics: string, code: string, state = base()) {
  const before = canonicalJson(state);
  const r = importIcs(state, { cal: "work", ics }, { clockMs: CLOCK });
  assert.equal(r.ok, false, "expected a refusal");
  assert.equal(!r.ok && r.code, code, !r.ok ? r.message : "");
  assert.equal(canonicalJson(state), before, "the input state must not change");
  return r as Extract<typeof r, { ok: false }>;
}

// Outlook writes Windows zone names with their current rules from 1601.
const winZone = (id: string, std: [string, string, string] | null, dst: [string, string] | null, off: string, dstOff = off) => [
  "BEGIN:VTIMEZONE", `TZID:${id}`,
  "BEGIN:STANDARD", `DTSTART:${std ? std[0] : "16010101T000000"}`, ...(std ? [`RRULE:FREQ=YEARLY;BYDAY=${std[1]};BYMONTH=${std[2]}`] : []), `TZOFFSETFROM:${dstOff}`, `TZOFFSETTO:${off}`, "END:STANDARD",
  ...(dst ? ["BEGIN:DAYLIGHT", `DTSTART:${dst[0]}`, `RRULE:FREQ=YEARLY;BYDAY=${dst[1]}`, `TZOFFSETFROM:${off}`, `TZOFFSETTO:${dstOff}`, "END:DAYLIGHT"] : []),
  "END:VTIMEZONE",
];
const WINDOWS = {
  "W. Europe Standard Time": winZone("W. Europe Standard Time", ["16011028T030000", "-1SU", "10"], ["16010325T020000", "-1SU;BYMONTH=3"], "+0100", "+0200"),
  "Romance Standard Time": winZone("Romance Standard Time", ["16011028T030000", "-1SU", "10"], ["16010325T020000", "-1SU;BYMONTH=3"], "+0100", "+0200"),
  "GMT Standard Time": winZone("GMT Standard Time", ["16011028T020000", "-1SU", "10"], ["16010325T010000", "-1SU;BYMONTH=3"], "+0000", "+0100"),
  "Central Standard Time": winZone("Central Standard Time", ["16011104T020000", "1SU", "11"], ["16010311T020000", "2SU;BYMONTH=3"], "-0600", "-0500"),
  "Eastern Standard Time": winZone("Eastern Standard Time", ["16011104T020000", "1SU", "11"], ["16010311T020000", "2SU;BYMONTH=3"], "-0500", "-0400"),
  "Mountain Standard Time": winZone("Mountain Standard Time", ["16011104T020000", "1SU", "11"], ["16010311T020000", "2SU;BYMONTH=3"], "-0700", "-0600"),
  "Pacific Standard Time": winZone("Pacific Standard Time", ["16011104T020000", "1SU", "11"], ["16010311T020000", "2SU;BYMONTH=3"], "-0800", "-0700"),
  "US Mountain Standard Time": winZone("US Mountain Standard Time", null, null, "-0700"),
  "India Standard Time": winZone("India Standard Time", null, null, "+0530"),
  "China Standard Time": winZone("China Standard Time", null, null, "+0800"),
  "Singapore Standard Time": winZone("Singapore Standard Time", null, null, "+0800"),
  "Tokyo Standard Time": winZone("Tokyo Standard Time", null, null, "+0900"),
  "AUS Eastern Standard Time": winZone("AUS Eastern Standard Time", ["16010401T030000", "1SU", "4"], ["16011007T020000", "1SU;BYMONTH=10"], "+1000", "+1100"),
  "(UTC-08:00) Pacific Time (US & Canada)": winZone("(UTC-08:00) Pacific Time (US & Canada)", ["16011104T020000", "1SU", "11"], ["16010311T020000", "2SU;BYMONTH=3"], "-0800", "-0700"),
  "Customized Time Zone": winZone("Customized Time Zone", ["16011104T020000", "1SU", "11"], ["16010311T020000", "2SU;BYMONTH=3"], "-0700", "-0600"),
} as const;

test("URLs, paths and path-shaped UIDs are ordinary content: stored and exported unescaped", async () => {
  const ics = cal(
    ...ev("calendar/2027/standup.ics", "DTSTART;TZID=America/Chicago:20270104T093000", "DURATION:PT15M", "SUMMARY:Stand-up",
      "LOCATION:https://zoom.us/j/81234567890?pwd=abc", "DESCRIPTION:/cc the team\\nJoin: https://meet.google.com/abc-defg-hij\\nC:\\\\Users\\\\x\\ndata:text/plain;base64,SGk=",
      "ATTACH:https://example.com/agenda.pdf"),
    ...ev("C:/Users/x/meeting.ics", "DTSTART:20270105T150000Z", "LOCATION:https://meet.google.com/abc-defg-hij", "URL:file:///tmp/x"),
  );
  const out = ok(base(), ics);
  const e = out.state.events["calendar/2027/standup.ics"];
  assert.ok(e);
  assert.equal(e.loc, "https://zoom.us/j/81234567890?pwd=abc");
  assert.equal(e.desc, "/cc the team\nJoin: https://meet.google.com/abc-defg-hij\nC:\\Users\\x\ndata:text/plain;base64,SGk=");
  assert.deepEqual(e.x, ["ATTACH:https://example.com/agenda.pdf"]);
  assert.equal(out.state.events["C:/Users/x/meeting.ics"]?.loc, "https://meet.google.com/abc-defg-hij");
  const exported = exportIcs(out.state, { cal: "work", clockMs: CLOCK });
  assert.ok(exported.ok);
  assert.match(exported.value.ics, /^LOCATION:https:\/\/zoom\.us\/j\/81234567890\?pwd=abc\r$/m);
  assert.match(exported.value.ics, /^UID:calendar\/2027\/standup\.ics\r$/m);
  // With the local Brain pin (34a48eb or later), Brain's own canonical() accepts the state byte-for-byte.
  const brain = new URL("../node_modules/@chiselkit/brain/src/common.ts", import.meta.url);
  if (existsSync(brain)) {
    const { canonical } = (await import(brain.href)) as { canonical: (v: unknown) => string };
    const text = canonical(out.state);
    assert.equal(Buffer.byteLength(text), canonicalBytes(out.state));
    assert.equal(text, canonicalJson(out.state));
  }
});

test("IcsTooLarge counts UTF-8 bytes against maxIcsBytes", () => {
  const filler = "é".repeat(LIMITS.maxIcsBytes / 2);
  const text = cal(...ev("big", "DTSTART:20270101T000000Z", `DESCRIPTION:${filler}`));
  assert.ok(text.length < LIMITS.maxIcsBytes);
  const r = refused(text, "IcsTooLarge");
  assert.deepEqual(r.details, { limit: "icsBytes", actual: Buffer.byteLength(text), max: LIMITS.maxIcsBytes });
});

test("CalendarTooLarge for maxEvents and maxStateBytes, with nothing imported", () => {
  const full = base();
  for (let i = 0; i < LIMITS.maxEvents - 1; i++) full.events[`e${i}`] = { cal: "home", start: "20270101" };
  const r = refused(cal(...ev("a", "DTSTART:20270101T000000Z"), ...ev("b", "DTSTART:20270101T000000Z")), "CalendarTooLarge", full);
  assert.deepEqual(r.details, { limit: "events", actual: LIMITS.maxEvents + 1, max: LIMITS.maxEvents });
  ok(full, cal(...ev("a", "DTSTART:20270101T000000Z")));

  const heavy = base();
  for (let i = 0; i < 390; i++) heavy.events[`h${i}`] = { cal: "home", start: "20270101", desc: "x".repeat(8000) };
  const desc = "y".repeat(8000);
  const many = cal(...Array.from({ length: 20 }, (_, i) => ev(`n${i}`, "DTSTART:20270101T000000Z", `DESCRIPTION:${desc}`)).flat());
  const b = refused(many, "CalendarTooLarge", heavy);
  assert.equal(b.details?.limit, "bytes");
  assert.ok((b.details?.actual as number) > LIMITS.maxStateBytes);
});

test("all-or-nothing: one bad value late in the file refuses the whole import and leaves state unchanged", () => {
  const good = Array.from({ length: 20 }, (_, i) => ev(`g${i}`, `DTSTART:202701${String(i + 1).padStart(2, "0")}T090000Z`)).flat();
  refused(cal(...good, ...ev("bad", "DTSTART:20270101T090000Z", "RRULE:FREQ=WEEKLY;BYDAY=XX")), "InvalidRecurrence");
  refused(cal(...good, ...ev("bad", "DTSTART:20270101T090000Z", "DTEND:20261231T090000Z")), "InvalidTime");
  refused(cal(...good, ...ev("bad", "DTSTART;VALUE=DATE:20270101", "DTEND:20270102T000000Z")), "InvalidTime");
  refused(cal(...good, ...ev("bad", "DTSTART:20270101T090000Z", "DTEND:20270101T100000Z", "DURATION:PT1H")), "InvalidTime");
  refused(cal(...good, ...ev("bad", "DTSTART:20270230T090000Z")), "InvalidTime");
  refused(cal(...good, ...ev("bad", "SUMMARY:no start")), "IcsParseError");
  refused(cal(...good, ...ev("bad", "DTSTART:20270101T090000Z", "RRULE:RSCALE=HEBREW;FREQ=YEARLY")), "InvalidRecurrence");
  refused(cal(...good, ...ev("bad", "DTSTART:20270101T090000Z", "RRULE:FREQ=DAILY;COUNT=3;UNTIL=20270201T000000Z")), "InvalidRecurrence");
  refused(cal(...good, ...ev("bad", "DTSTART:20270101T090000Z", "EXRULE:FREQ=WEEKLY")), "InvalidRecurrence");
  refused(cal(...good, ...ev("bad", "DTSTART;TZID=Mars/Olympus:20270101T090000")), "InvalidZone");
  refused(cal(...good, ...ev("g1", "DTSTART:20270101T090000Z", "SUMMARY:different")), "DuplicateId");
  refused(cal(...good, "CALSCALE:HEBREW"), "IcsParseError");
  refused(cal(...good, ...ev("bad", "DTSTART:20270101T090000Z", "BEGIN:VALARM", "END:VEVENT")), "IcsParseError");
});

test("lenient where exports are sloppy: LF endings, lower case, no END:VCALENDAR, missing UID, identical duplicates, tab folds", () => {
  const text = "begin:vcalendar\nversion:2.0\nbegin:vevent\ndtstart;tzid=america/chicago:20270104T093000\nsummary:Lower\n\tcase\nend:vevent\n" +
    "BEGIN:VEVENT\r\nUID:dup\r\nDTSTART:20270101T000000Z\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:dup\r\nDTSTART:20270101T000000Z\r\nEND:VEVENT\r\n";
  const out = ok(base(), text);
  assert.equal(out.report.generatedUids.length, 1);
  const uid = out.report.generatedUids[0] as string;
  assert.match(uid, /^chiselkit-[0-9a-f]{16}@generated$/);
  assert.equal(out.state.events[uid]?.title, "Lowercase");
  assert.equal(out.state.events[uid]?.start, "20270104T093000@America/Chicago");
  assert.ok(out.state.events.dup);
  const again = ok(base(), text);
  assert.deepEqual(again.report.generatedUids, [uid]);
});

test("TZIDs: IANA names, links, any case, and path prefixes map directly", () => {
  const ics = cal(
    ...ev("a", "DTSTART;TZID=US/Central:20270104T093000"),
    ...ev("b", "DTSTART;TZID=Asia/Calcutta:20270104T093000"),
    ...ev("c", "DTSTART;TZID=/mozilla.org/20070129_1/Europe/Berlin:20270104T093000"),
    ...ev("d", "DTSTART;TZID=/softwarestudio.org/Olson_20011030_5/America/New_York:20270104T093000"),
    ...ev("e", "DTSTART;TZID=\"europe/london\":20270104T093000"),
  );
  const out = ok(base(), ics);
  assert.deepEqual(Object.fromEntries(Object.entries(out.state.events).map(([k, v]) => [k, v.start])), {
    a: "20270104T093000@America/Chicago",
    b: "20270104T093000@Asia/Kolkata",
    c: "20270104T093000@Europe/Berlin",
    d: "20270104T093000@America/New_York",
    e: "20270104T093000@Europe/London",
  });
  assert.deepEqual(out.report.zones.map((z) => [z.tzid, z.method]), [
    ["/mozilla.org/20070129_1/Europe/Berlin", "prefix"],
    ["/softwarestudio.org/Olson_20011030_5/America/New_York", "prefix"],
    ["Asia/Calcutta", "name"],
    ["US/Central", "name"],
    ["europe/london", "name"],
  ]);
});

test("Windows and custom VTIMEZONEs map to IANA zones by matching their rules against tzdb", () => {
  const expected: Record<string, string> = {
    "W. Europe Standard Time": "Europe/Berlin",
    "Romance Standard Time": "Europe/Berlin",
    "GMT Standard Time": "Europe/London",
    "Central Standard Time": "America/Chicago",
    "Eastern Standard Time": "America/New_York",
    "Mountain Standard Time": "America/Denver",
    "Pacific Standard Time": "America/Los_Angeles",
    "US Mountain Standard Time": "America/Phoenix",
    "India Standard Time": "Asia/Kolkata",
    "China Standard Time": "Asia/Shanghai",
    "Singapore Standard Time": "Asia/Singapore",
    "Tokyo Standard Time": "Asia/Tokyo",
    "AUS Eastern Standard Time": "Australia/Sydney",
    "(UTC-08:00) Pacific Time (US & Canada)": "America/Los_Angeles",
    "Customized Time Zone": "America/Denver",
  };
  const ids = Object.keys(WINDOWS) as (keyof typeof WINDOWS)[];
  const ics = cal(...ids.flatMap((id) => WINDOWS[id]), ...ids.flatMap((id, i) => ev(`w${i}`, `DTSTART;TZID="${id}":20270614T093000`, `DTEND;TZID="${id}":20270614T103000`, "RRULE:FREQ=WEEKLY")));
  const out = ok(base(), ics);
  for (const [i, id] of ids.entries()) {
    assert.equal(out.state.events[`w${i}`]?.start, `20270614T093000@${expected[id]}`, id);
    const z = out.report.zones.find((r) => r.tzid === id);
    assert.equal(z?.method, "rules");
    assert.equal(z?.exact, true);
  }
});

test("an Outlook series started before its zone's current rules still maps (matched from the reference year on)", () => {
  const ics = cal(...WINDOWS["Eastern Standard Time"], ...ev("old", "DTSTART;TZID=Eastern Standard Time:20050307T090000", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;BYDAY=MO"));
  const out = ok(base(), ics);
  assert.equal(out.state.events.old?.start, "20050307T090000@America/New_York");
  const z = out.report.zones[0];
  assert.equal(z?.zone, "America/New_York");
  assert.equal(z?.exact, false);
});

test("unmatched VTIMEZONE: single events fall back to exact UTC instants; recurring events are refused", () => {
  const odd = ["BEGIN:VTIMEZONE", "TZID:Odd Time", "BEGIN:STANDARD", "DTSTART:16010101T000000", "RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=2", "TZOFFSETFROM:+0317", "TZOFFSETTO:+0217", "END:STANDARD",
    "BEGIN:DAYLIGHT", "DTSTART:16010101T000000", "RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=7", "TZOFFSETFROM:+0217", "TZOFFSETTO:+0317", "END:DAYLIGHT", "END:VTIMEZONE"];
  const out = ok(base(), cal(...odd, ...ev("single", "DTSTART;TZID=Odd Time:20270614T093000", "DTEND;TZID=Odd Time:20270614T103000")));
  assert.equal(out.state.events.single?.start, "20270614T071300Z");
  assert.equal(out.state.events.single?.end, "20270614T081300Z");
  assert.deepEqual(out.report.zones[0], { tzid: "Odd Time", zone: null, method: "utc-fallback", years: [2027, 2027] });
  const r = refused(cal(...odd, ...ev("series", "DTSTART;TZID=Odd Time:20270614T093000", "RRULE:FREQ=DAILY")), "InvalidZone");
  assert.equal(r.details?.reason, "unmatched");
  const u = refused(cal(...ev("x", "DTSTART;TZID=Pacific Standard Time:20270614T093000")), "InvalidZone");
  assert.equal(u.details?.reason, "unknown");
});

test("overrides are complete instances: no DTEND/DURATION is copied from the master; RANGE and orphans", () => {
  const ics = cal(
    ...ev("s", "DTSTART;TZID=America/Chicago:20270104T093000", "DTEND;TZID=America/Chicago:20270104T100000", "RRULE:FREQ=WEEKLY", "SUMMARY:Master", "LOCATION:Room 1"),
    ...ev("s", "RECURRENCE-ID;TZID=America/Chicago:20270111T093000", "DTSTART;TZID=America/Chicago:20270111T110000", "SUMMARY:Moved"),
    ...ev("s", "RECURRENCE-ID;RANGE=THISANDFUTURE;TZID=America/Chicago:20270201T093000", "DTSTART;TZID=America/Chicago:20270201T080000", "DURATION:PT45M"),
    ...ev("orphan", "RECURRENCE-ID:20270301T150000Z", "DTSTART:20270301T160000Z", "SUMMARY:Lonely"),
  );
  const out = ok(base(), ics);
  assert.deepEqual(out.state.events.s?.ov, {
    "20270111T093000@America/Chicago": { start: "20270111T110000@America/Chicago", title: "Moved" },
    "20270201T093000@America/Chicago": { start: "20270201T080000@America/Chicago", dur: "PT45M", range: "THISANDFUTURE" },
  });
  assert.deepEqual(out.report.orphans, ["orphan"]);
  assert.deepEqual(out.state.events.orphan?.x, ["RECURRENCE-ID:20270301T150000Z"]);
  const exported = exportIcs(out.state, { cal: "work", clockMs: CLOCK });
  assert.ok(exported.ok);
  assert.match(exported.value.ics, /UID:orphan\r\nDTSTAMP:20261216T120000Z\r\nDTSTART:20270301T160000Z\r\nSUMMARY:Lonely\r\nRECURRENCE-ID:20270301T150000Z\r\n/);
});

test("RDATE periods, EXDATE lists, RELATED-TO;RELTYPE=SIBLING raw lines round-trip", () => {
  const ics = cal(...ev("p", "DTSTART;TZID=Europe/Berlin:20270104T093000", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;COUNT=10",
    "RDATE;VALUE=PERIOD;TZID=Europe/Berlin:20270120T100000/20270120T120000,20270121T100000/PT2H",
    "RDATE;TZID=Europe/Berlin:20270122T093000", "EXDATE;TZID=Europe/Berlin:20270111T093000,20270118T093000", "RELATED-TO;RELTYPE=SIBLING:head-uid@example.com"));
  const out = ok(base(), ics);
  const e = out.state.events.p;
  assert.deepEqual(e?.rdate, [
    { start: "20270120T100000@Europe/Berlin", end: "20270120T120000@Europe/Berlin" },
    { start: "20270121T100000@Europe/Berlin", dur: "PT2H" },
    "20270122T093000@Europe/Berlin",
  ]);
  assert.deepEqual(e?.exdate, ["20270111T093000@Europe/Berlin", "20270118T093000@Europe/Berlin"]);
  assert.deepEqual(e?.x, ["RELATED-TO;RELTYPE=SIBLING:head-uid@example.com"]);
  const exported = exportIcs(out.state, { cal: "work", clockMs: CLOCK });
  assert.ok(exported.ok);
  assert.ok(exported.value.ics.includes("\r\nRELATED-TO;RELTYPE=SIBLING:head-uid@example.com\r\n"));
  assert.ok(exported.value.ics.replace(/\r\n /g, "").includes("\r\nRDATE;VALUE=PERIOD;TZID=Europe/Berlin:20270120T100000/20270120T120000,20270121T100000/PT2H\r\n"));
});

test("raw guards: over-long raw lines and raw lines beyond 64 are dropped whole and reported; long text is truncated and reported", () => {
  const alarms = Array.from({ length: 15 }, (_, i) => ["BEGIN:VALARM", "ACTION:DISPLAY", `TRIGGER:-PT${i}M`, "DESCRIPTION:R", "END:VALARM"]).flat();
  const ics = cal(...ev("g", "DTSTART:20270101T000000Z", `X-ALT-DESC;FMTTYPE=text/html:<html>${"x".repeat(9000)}</html>`, "X-KEEP:1", `DESCRIPTION:${"d".repeat(9000)}`, ...alarms));
  const out = ok(base(), ics);
  const e = out.state.events.g;
  assert.equal(e?.desc?.length, LIMITS.maxTextLength);
  assert.deepEqual(out.report.truncated, [{ uid: "g", prop: "DESCRIPTION", length: 9000 }]);
  assert.equal(e?.x?.length, 1 + 12 * 5);
  assert.equal(e?.x?.[0], "X-KEEP:1");
  assert.deepEqual(out.report.dropped.map((d) => d.reason), ["rawLineTooLong", "tooManyRawLines", "tooManyRawLines", "tooManyRawLines"]);
  assert.equal(e?.x?.filter((l) => l === "BEGIN:VALARM").length, e?.x?.filter((l) => l === "END:VALARM").length);
});

test("merge upserts by UID, replace swaps the calendar's events; UIDs are unique across calendars", () => {
  const first = ok(base(), cal("X-WR-CALNAME:Work", ...ev("a", "DTSTART:20270101T000000Z"), ...ev("b", "DTSTART:20270101T000000Z")));
  const merged = ok(first.state, cal("X-WR-CALNAME:Work", "METHOD:PUBLISH", ...ev("b", "DTSTART:20270102T000000Z"), ...ev("c", "DTSTART:20270101T000000Z")));
  assert.deepEqual([merged.report.created, merged.report.updated, merged.report.deleted], [["c"], ["b"], []]);
  assert.deepEqual(Object.keys(merged.state.events).sort(), ["a", "b", "c"]);
  assert.deepEqual(merged.state.cals.work?.x, ["X-WR-CALNAME:Work", "METHOD:PUBLISH"]);
  const replaced = ok(merged.state, cal(...ev("c", "DTSTART:20270101T000000Z")), "replace");
  assert.deepEqual([replaced.report.created, replaced.report.updated, replaced.report.deleted], [[], ["c"], ["a", "b"]]);
  assert.equal(replaced.state.cals.work?.x, undefined);
  const other = base();
  other.events.c = { cal: "home", start: "20270101" };
  assert.equal(refused(cal(...ev("c", "DTSTART:20270101T000000Z")), "DuplicateId", other).details?.cal, "home");
  const r = importIcs(base(), { cal: "nope", ics: cal() });
  assert.equal(!r.ok && r.code, "UnknownCalendar");
});

test("VAVAILABILITY with weekly AVAILABLE windows maps to availability; other shapes are kept raw", () => {
  const ics = cal(
    "BEGIN:VAVAILABILITY", "UID:av1", "DTSTAMP:20260101T000000Z", "ORGANIZER:mailto:ana@example.com", "DTSTART;TZID=America/Chicago:20270101T000000",
    "BEGIN:AVAILABLE", "UID:av1-1", "DTSTAMP:20260101T000000Z", "DTSTART;TZID=America/Chicago:20270104T090000", "DTEND;TZID=America/Chicago:20270104T120000", "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "END:AVAILABLE",
    "BEGIN:AVAILABLE", "UID:av1-2", "DTSTAMP:20260101T000000Z", "DTSTART;TZID=America/Chicago:20270104T130000", "DURATION:PT11H", "RRULE:FREQ=WEEKLY;BYDAY=MO", "END:AVAILABLE",
    "END:VAVAILABILITY",
    "BEGIN:VAVAILABILITY", "UID:av2", "DTSTAMP:20260101T000000Z", "ORGANIZER:mailto:ben@example.com", "PRIORITY:1",
    "BEGIN:AVAILABLE", "UID:av2-1", "DTSTAMP:20260101T000000Z", "DTSTART;TZID=America/Chicago:20270104T220000", "DTEND;TZID=America/Chicago:20270105T060000", "RRULE:FREQ=WEEKLY;BYDAY=MO", "END:AVAILABLE",
    "END:VAVAILABILITY",
  );
  const out = ok(base(), ics);
  assert.deepEqual(out.state.avail, {
    "mailto:ana@example.com": {
      zone: "America/Chicago",
      start: "20270101T000000@America/Chicago",
      windows: [{ days: ["MO", "TU", "WE", "TH", "FR"], from: "0900", to: "1200" }, { days: ["MO"], from: "1300", to: "2400" }],
    },
  });
  assert.equal(out.state.cals.work?.x?.[0], "BEGIN:VAVAILABILITY");
  assert.ok(out.state.cals.work?.x?.includes("PRIORITY:1"));
  const exported = exportIcs(out.state, { cal: "work", clockMs: CLOCK });
  assert.ok(exported.ok);
  const again = ok(base(), exported.value.ics);
  assert.equal(canonicalJson(again.state.avail), canonicalJson(out.state.avail));
});

test("parseIcs reports the TZID mapping and is usable without a state", () => {
  const p = parseIcs(cal(...WINDOWS["Tokyo Standard Time"], ...ev("t", "DTSTART;TZID=Tokyo Standard Time:20270101T090000")), { clockMs: CLOCK });
  assert.ok(p.ok);
  assert.deepEqual(p.value.report.zones, [{ tzid: "Tokyo Standard Time", zone: "Asia/Tokyo", method: "rules", years: [2027, 2027], exact: true }]);
});
