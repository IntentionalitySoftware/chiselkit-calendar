import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS, calendarKit, emptyState, readCalendar, type Edit, type State } from "../src/index.ts";

const inputs = { clockMs: Date.UTC(2026, 11, 16, 12), seed: "1", timeZone: "UTC" };
const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR"] as ("MO" | "TU" | "WE" | "TH" | "FR")[];
const CHI = "mailto:chi@acme.example";
const LON = "mailto:lon@acme.example";
const KOL = "mailto:kol@acme.example";

function build(edits: Edit[], zone = "UTC"): State {
  const r = calendarKit.apply(emptyState(zone), edits, inputs);
  if (!r.ok) assert.fail(`${r.code} ${JSON.stringify(r.details)}`);
  return r.value.state;
}
function ok(r: any): any {
  if (!r.ok) assert.fail(`${r.code}: ${r.message} ${JSON.stringify(r.details)}`);
  return r.value;
}
const starts = (v: any) => v.results.map((x: any) => x.start);

const team = build([
  { op: "addCalendar", id: "c", calendar: { name: "Team" } },
  { op: "addResource", id: "room-1", resource: { name: "Room 1", kind: "room" } },
  { op: "addResource", id: "room-2", resource: { name: "Room 2", kind: "room" } },
  { op: "setAvailability", owner: CHI, availability: { zone: "America/Chicago", windows: [{ days: WEEKDAYS, from: "0900", to: "1700" }] } },
  { op: "setAvailability", owner: LON, availability: { zone: "Europe/London", windows: [{ days: WEEKDAYS, from: "0900", to: "1700" }] } },
  { op: "setAvailability", owner: KOL, availability: { zone: "Asia/Kolkata", windows: [{ days: WEEKDAYS, from: "0900", to: "1700" }] } },
]);
const day = (d: string) => ({ from: `${d}T000000Z`, to: `${d}T235959Z` });

test("cross-zone working hours: Chicago and London overlap moves with each DST change; Kolkata on its own half-hour grid", () => {
  const q = (d: string) => ({ read: "findSlots", window: day(d), duration: "PT1H", required: [CHI, LON], step: "PT30M" });
  // Both on standard time: Chicago 15:00-23:00Z, London 09:00-17:00Z.
  assert.deepEqual(starts(ok(readCalendar(team, q("20270308")))), ["20270308T150000Z", "20270308T153000Z", "20270308T160000Z"]);
  // US on daylight time from 2027-03-14, the UK from 2027-03-28: three weeks with a three-hour overlap.
  assert.deepEqual(starts(ok(readCalendar(team, q("20270315")))), ["20270315T140000Z", "20270315T143000Z", "20270315T150000Z", "20270315T153000Z", "20270315T160000Z"]);
  assert.deepEqual(starts(ok(readCalendar(team, q("20270329")))), ["20270329T140000Z", "20270329T143000Z", "20270329T150000Z"]);
  // All three: no common hour; the statistics say who blocked.
  const none = ok(readCalendar(team, { read: "findSlots", window: day("20270308"), duration: "PT1H", required: [CHI, LON, KOL], step: "PT30M" }));
  assert.equal(none.count, 0);
  assert.ok(none.searched.blocked.every((b: any) => b.unavailable > 0));
  // London + Kolkata (09:00-11:30Z) on Kolkata's whole hours (:30 UTC), Chicago optional and never free.
  const lk = ok(readCalendar(team, { read: "findSlots", window: day("20270308"), duration: "PT1H", required: [LON, KOL], optional: [CHI], step: "PT1H", evalZone: "Asia/Kolkata" }));
  assert.deepEqual(starts(lk), ["20270308T093000Z", "20270308T103000Z"]);
  assert.deepEqual(lk.results[0].local, { start: "20270308T150000@Asia/Kolkata", end: "20270308T160000@Asia/Kolkata" });
  assert.deepEqual(lk.results[0].optional, { free: [], busy: [{ who: CHI, reason: "unavailable" }] });
});

test("DST-day availability: the skipped hour is not available, the repeated hour counts twice", () => {
  const s = build([{ op: "setAvailability", owner: CHI, availability: { zone: "America/Chicago", windows: [{ days: ["SU"], from: "0100", to: "0400" }] } }]);
  const fb = (d: string) => ok(readCalendar(s, { read: "freeBusy", who: [CHI], window: { from: `${d}T000000Z`, to: `${d}T120000Z` } })).busy[0].unavailable;
  assert.deepEqual(fb("20270314"), [{ from: "20270314T000000Z", to: "20270314T070000Z" }, { from: "20270314T090000Z", to: "20270314T120000Z" }], "01:00 CST to 04:00 CDT is two hours");
  assert.deepEqual(fb("20271107"), [{ from: "20271107T000000Z", to: "20271107T060000Z" }, { from: "20271107T100000Z", to: "20271107T120000Z" }], "01:00 CDT to 04:00 CST is four hours");
  const find = (d: string, dur: string) => starts(ok(readCalendar(s, { read: "findSlots", window: { from: `${d}T000000Z`, to: `${d}T120000Z` }, duration: dur, required: [CHI], evalZone: "America/Chicago" })));
  assert.deepEqual(find("20270314", "PT3H"), []);
  assert.deepEqual(find("20270314", "PT2H"), ["20270314T070000Z"]);
  // The 15-minute local grid repeats 01:00-01:45 on the fall-back day: 06:00-07:00Z are all candidates.
  assert.deepEqual(find("20271107", "PT3H"), ["20271107T060000Z", "20271107T061500Z", "20271107T063000Z", "20271107T064500Z", "20271107T070000Z"]);
});

test("freeBusy: STATUS, TRANSP, PARTSTAT, overrides, T1/T3 placement and external intervals", () => {
  const C = "America/Chicago";
  const s = build(
    [
      { op: "addCalendar", id: "c", calendar: { name: "Chi", owner: CHI } },
      { op: "createEvent", uid: "tent", event: { cal: "c", start: `20270104T090000@${C}`, dur: "PT1H", status: "TENTATIVE" } },
      { op: "createEvent", uid: "overlap", event: { cal: "c", start: `20270104T093000@${C}`, dur: "PT1H" } },
      { op: "createEvent", uid: "maybe", event: { cal: "c", start: `20270104T120000@${C}`, dur: "PT30M", att: [{ addr: "mailto:CHI@acme.example", ps: "TENTATIVE" }] } },
      { op: "createEvent", uid: "declined", event: { cal: "c", start: `20270104T130000@${C}`, dur: "PT30M", att: [{ addr: CHI, ps: "DECLINED" }] } },
      { op: "createEvent", uid: "delegated", event: { cal: "c", start: `20270104T133000@${C}`, dur: "PT30M", att: [{ addr: CHI, ps: "DELEGATED" }] } },
      { op: "createEvent", uid: "free", event: { cal: "c", start: `20270104T140000@${C}`, dur: "PT30M", transp: "TRANSPARENT" } },
      { op: "createEvent", uid: "daily", event: { cal: "c", start: `20270104T150000@${C}`, dur: "PT30M", rrule: { freq: "DAILY", count: 2 }, ov: { [`20270105T150000@${C}`]: { start: `20270105T150000@${C}`, dur: "PT30M", status: "CANCELLED" } } } },
      { op: "createEvent", uid: "allday", event: { cal: "c", start: "20270106" } },
      { op: "createEvent", uid: "floating", event: { cal: "c", start: "20270107T090000", dur: "PT1H" } },
    ],
    C,
  );
  const w = { from: `20270104T000000@${C}`, to: `20270105T000000@${C}` };
  const one = ok(readCalendar(s, { read: "freeBusy", who: [CHI], window: w, external: [{ who: "mailto:Chi@Acme.Example", from: `20270104T160000@${C}`, to: `20270104T170000@${C}`, type: "BUSY-TENTATIVE" }] })).busy[0];
  assert.deepEqual(one.intervals, [
    { from: "20270104T150000Z", to: "20270104T153000Z", type: "BUSY-TENTATIVE" },
    { from: "20270104T153000Z", to: "20270104T163000Z", type: "BUSY" },
    { from: "20270104T180000Z", to: "20270104T183000Z", type: "BUSY-TENTATIVE" },
    { from: "20270104T210000Z", to: "20270104T213000Z", type: "BUSY" },
    { from: "20270104T220000Z", to: "20270104T230000Z", type: "BUSY-TENTATIVE" },
  ]);
  assert.equal(one.kind, "participant");
  assert.deepEqual(one.unavailable, [], "no availability: always available");
  const tue = ok(readCalendar(s, { read: "freeBusy", who: [CHI], window: { from: `20270105T000000@${C}`, to: `20270106T000000@${C}` } })).busy[0];
  assert.deepEqual(tue.intervals, [], "the cancelled override frees Tuesday's instance");
  // T1: an all-day event is the evaluation zone's day; T3: a floating event is placed there too.
  const at = (zone: string, from: string, to: string) => ok(readCalendar(s, { read: "freeBusy", who: [CHI], window: { from, to }, evalZone: zone })).busy[0].intervals;
  assert.deepEqual(at(C, "20270106T000000Z", "20270108T000000Z"), [{ from: "20270106T060000Z", to: "20270107T060000Z", type: "BUSY" }, { from: "20270107T150000Z", to: "20270107T160000Z", type: "BUSY" }]);
  assert.deepEqual(at("Asia/Kolkata", "20270105T000000Z", "20270108T000000Z"), [{ from: "20270105T183000Z", to: "20270106T183000Z", type: "BUSY" }, { from: "20270107T033000Z", to: "20270107T043000Z", type: "BUSY" }]);
});

test("findSlots: buffers, tentative policy, ranking by optional attendees then preferred ranges, resource pools", () => {
  const C = "America/Chicago";
  const s = build(
    [
      { op: "addCalendar", id: "c", calendar: { name: "Team" } },
      { op: "addResource", id: "room-1", resource: { name: "Room 1", kind: "room" } },
      { op: "addResource", id: "room-2", resource: { name: "Room 2", kind: "room" } },
      { op: "addResource", id: "projector", resource: { name: "Projector", kind: "equipment" } },
      { op: "createEvent", uid: "a", event: { cal: "c", start: `20270104T100000@${C}`, dur: "PT1H", org: CHI, res: ["room-1"] } },
      { op: "createEvent", uid: "b", event: { cal: "c", start: `20270104T130000@${C}`, dur: "PT1H", org: LON, status: "TENTATIVE" } },
    ],
    C,
  );
  const base = { read: "findSlots", window: { from: `20270104T090000@${C}`, to: `20270104T150000@${C}` }, duration: "PT1H", step: "PT30M", maxResults: 100 };
  const local = (v: any) => v.results.map((x: any) => x.local.start.slice(9, 13));
  assert.deepEqual(local(ok(readCalendar(s, { ...base, required: [CHI] }))), ["0900", "1100", "1130", "1200", "1230", "1300", "1330", "1400"]);
  assert.deepEqual(local(ok(readCalendar(s, { ...base, required: [CHI], bufferBefore: "PT15M", bufferAfter: "PT15M" }))), ["1130", "1200", "1230", "1300", "1330", "1400"]);
  // Tentative time blocks by default and is free with tentative: "free".
  assert.deepEqual(local(ok(readCalendar(s, { ...base, required: [LON] }))), ["0900", "0930", "1000", "1030", "1100", "1130", "1200", "1400"]);
  assert.equal(ok(readCalendar(s, { ...base, required: [LON], tentative: "free" })).count, 11);
  // Optional attendees outrank preferred ranges, which outrank earliest.
  const ranked = ok(readCalendar(s, { ...base, required: [CHI], optional: [LON], preferred: [{ from: "1330", to: "1500" }] }));
  assert.deepEqual(local(ranked), ["1400", "0900", "1100", "1130", "1200", "1330", "1230", "1300"]);
  assert.deepEqual(ranked.results[1].optional, { free: [LON], busy: [] });
  assert.deepEqual(ranked.results[6].optional, { free: [], busy: [{ who: LON, reason: "tentative" }] });
  // Pools: the first pool takes its first free member that still lets later pools succeed.
  const pools = ok(readCalendar(s, { ...base, required: [CHI], resources: ["projector", { anyOf: ["room-1", "room-2"] }, { anyOf: ["room-1"] }] }));
  assert.deepEqual(pools.results[0].resources, [{ id: "projector", pool: null }, { id: "room-2", pool: 0 }, { id: "room-1", pool: 1 }]);
  const busyRoom = ok(readCalendar(s, { ...base, window: { from: `20270104T100000@${C}`, to: `20270104T110000@${C}` }, resources: [{ anyOf: ["room-1", "room-2"] }] }));
  assert.deepEqual(busyRoom.results[0].resources, [{ id: "room-2", pool: 0 }]);
  const twoRooms = ok(readCalendar(s, { ...base, window: { from: `20270104T100000@${C}`, to: `20270104T110000@${C}` }, resources: [{ anyOf: ["room-1", "room-2"] }, { anyOf: ["room-2", "room-1"] }] }));
  assert.equal(twoRooms.count, 0);
  assert.equal(twoRooms.searched.noResource, 1);
});

test("findSlots and freeBusy refusals: typed QueryTooLarge for each published limit, InvalidQuery reasons for impossible requests", () => {
  const w = { from: "20270104T000000Z", to: "20270105T000000Z" };
  const fs = (q: object) => readCalendar(team, { read: "findSlots", window: w, duration: "PT30M", required: [CHI], ...q });
  const code = (r: any) => (r.ok ? "ok" : `${r.code}:${r.details?.limit ?? r.details?.reason ?? ""}`);
  const many = Array.from({ length: LIMITS.maxQueryParticipants + 1 }, (_, i) => `mailto:p${i}@acme.example`);
  assert.equal(code(fs({ required: many })), "QueryTooLarge:participants");
  assert.equal(code(readCalendar(team, { read: "freeBusy", who: many, window: w })), "QueryTooLarge:participants");
  assert.equal(code(fs({ window: { from: "20270101T000000Z", to: "20270501T000000Z" } })), "QueryTooLarge:window");
  const dense = build([
    { op: "addCalendar", id: "c", calendar: { name: "Dense", owner: CHI } },
    { op: "createEvent", uid: "pulse", event: { cal: "c", start: "20270101T000000Z", dur: "PT1M", rrule: { freq: "MINUTELY", interval: 2 } } },
  ]);
  assert.equal(code(readCalendar(dense, { read: "freeBusy", who: [CHI], window: { from: "20270101T000000Z", to: "20270301T000000Z" } })), "TooManyInstances:");
  // About 19,400 two-minute instances, reported for the same person under three spellings: over maxFreeBusyIntervals.
  const spellings = [CHI, CHI.toUpperCase().replace("MAILTO:", "mailto:"), "mailto:Chi@acme.example"];
  assert.equal(code(readCalendar(dense, { read: "freeBusy", who: spellings, window: { from: "20270101T000000Z", to: "20270128T000000Z" } })), "QueryTooLarge:intervals");
  assert.equal(code(readCalendar(team, { read: "freeBusy", who: [CHI], window: { from: "20270101T000000Z", to: "20280103T000000Z" } })), "QueryTooLarge:window");
  assert.equal(code(fs({ maxResults: LIMITS.maxSlotResults + 1 })), "QueryTooLarge:results");
  assert.equal(code(fs({ step: "PT1M" })), "QueryTooLarge:step");
  const ext = Array.from({ length: LIMITS.maxExternalIntervals + 1 }, () => ({ who: CHI, from: 0, to: 60 }));
  assert.equal(code(fs({ external: ext })), "QueryTooLarge:external");
  assert.equal(code(readCalendar(team, { read: "freeBusy", who: [CHI], window: w, external: ext })), "QueryTooLarge:external");
  assert.equal(code(fs({ required: [] })), "InvalidQuery:noParticipants");
  assert.equal(code(fs({ required: [CHI], optional: ["MAILTO:CHI@acme.example"] })), "InvalidQuery:duplicateParticipant");
  assert.equal(code(fs({ duration: "PT0S" })), "InvalidQuery:durationNotPositive");
  assert.equal(code(fs({ duration: "P2D" })), "InvalidQuery:durationExceedsWindow");
  assert.equal(code(fs({ earliest: "1700", latest: "0900" })), "InvalidQuery:emptyBounds");
  assert.equal(code(fs({ duration: "PT3H", earliest: "0900", latest: "1100" })), "InvalidQuery:durationExceedsBounds");
  assert.equal(code(fs({ step: "PT330S" })), "InvalidQuery:step");
  assert.equal(code(fs({ resources: ["room-1", { anyOf: ["room-1"] }] })), "InvalidQuery:emptyPool");
  assert.equal(code(fs({ resources: ["room-9"] })), "UnknownResource:");
  assert.equal(code(fs({ evalZone: "Mars/Olympus" })), "InvalidZone:");
  assert.equal(code(fs({ bufferBefore: "-PT5M" })), "InvalidQuery:negativeDuration");
  assert.equal(code(fs({ duration: "1 hour" })), "InvalidQuery:");
  assert.equal(code(fs({})), "ok");
});
