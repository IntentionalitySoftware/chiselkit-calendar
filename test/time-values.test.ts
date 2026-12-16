import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addDuration,
  compare,
  difference,
  eventBounds,
  eventEnd,
  formatDuration,
  formatTime,
  getZone,
  instantAfter,
  instantToLocal,
  parseDuration,
  parseTime,
  resolveLocal,
  toInstant,
  type DurationValue,
  type EvalContext,
  type TimeValue,
} from "../src/index.ts";

const v = (text: string): TimeValue => {
  const r = parseTime(text);
  assert.ok(r.ok, text);
  return r.value;
};
const d = (text: string): DurationValue => {
  const r = parseDuration(text);
  assert.ok(r, text);
  return r;
};
const utc = (iso: string) => Date.parse(iso) / 1000;
const add = (value: string, dur: string, ctx: EvalContext = {}) => {
  const r = addDuration(v(value), d(dur), ctx);
  assert.ok(r.ok, `${value} + ${dur}`);
  return formatTime(r.value);
};
const at = (value: string, ctx: EvalContext = {}) => {
  const r = toInstant(v(value), ctx);
  assert.ok(r.ok, value);
  return r.value;
};
const bounds = (start: string, end: string | undefined, zone: string) => {
  const r = eventBounds(v(start), end ? { end: v(end) } : {}, { zone });
  assert.ok(r.ok, `${start} ${zone}`);
  return { start: r.value.start, end: r.value.end, hours: (r.value.end - r.value.start) / 3600 };
};

test("the four value types parse, format and round-trip; links resolve to canonical zones", () => {
  for (const text of ["20270314", "20270314T023000", "20270314T083000Z", "20270314T023000@America/Chicago", "19000101T000000@Europe/London", "99991231T235959Z"]) {
    assert.equal(formatTime(v(text)), text);
  }
  assert.deepEqual(v("20270314"), { kind: "date", day: 20_891 });
  assert.equal(v("20270314T083000Z").kind, "utc");
  assert.equal(formatTime(v("20270314T090000@US/Central")), "20270314T090000@America/Chicago");
  assert.equal(formatTime(v("20270314T090000@Asia/Calcutta")), "20270314T090000@Asia/Kolkata");
});

test("malformed values and unknown zones are typed errors", () => {
  for (const text of ["20270230", "20270314T240000", "20270314T235960", "20271301", "2027031", "20270314T0830", "20270314T083000+0100"]) {
    const r = parseTime(text);
    assert.ok(!r.ok && r.code === "InvalidTime", text);
  }
  const r = parseTime("20270314T090000@Mars/Olympus_Mons");
  assert.ok(!r.ok && r.code === "InvalidZone");
  const res = resolveLocal("Mars/Olympus_Mons", 0, "compatible");
  assert.ok(!res.ok && res.code === "InvalidZone");
  const floating = toInstant(v("20270314T090000"));
  assert.ok(!floating.ok && floating.code === "InvalidZone", "floating needs an evaluation zone");
});

test("RFC 5545 durations parse and format canonically", () => {
  assert.deepEqual(d("P2W"), { sign: 1, weeks: 2, days: 0, seconds: 0 });
  assert.deepEqual(d("-PT15M"), { sign: -1, weeks: 0, days: 0, seconds: 900 });
  assert.deepEqual(d("P1DT2H3M4S"), { sign: 1, weeks: 0, days: 1, seconds: 7384 });
  assert.equal(formatDuration(d("P2W")), "P2W");
  assert.equal(formatDuration(d("PT90M")), "PT1H30M");
  assert.equal(formatDuration(d("P1W2D")), "P9D");
  assert.equal(formatDuration(d("+PT1H30S")), "PT1H0M30S");
  assert.equal(formatDuration(d("PT2M5S")), "PT2M5S");
  assert.equal(formatDuration(d("P1DT3600S")), "P1DT1H");
  for (const text of ["P2W", "P1D", "PT1H", "PT1H30M", "PT1H0M30S", "P1DT2H3M4S", "-PT15M", "PT25H", "PT0S"]) assert.equal(formatDuration(d(text)), text);
  assert.equal(formatDuration(d("PT0S")), "PT0S");
  assert.equal(formatDuration(d("P0D")), "PT0S");
  for (const bad of ["P", "PT", "P1DT", "1D", "P1.5D", "PT1D", "P1H", "P-1D", "p1d", "P1M"]) assert.equal(parseDuration(bad), undefined, bad);
});

test("resolution modes: compatible, skip (nonexistent for D1) and reject", () => {
  const gap = { year: 2027, month: 3, day: 14, hour: 2, minute: 30, second: 0 };
  const compatible = resolveLocal("America/Chicago", gap, "compatible");
  assert.deepEqual(compatible, { ok: true, value: { kind: "instant", instant: utc("2027-03-14T08:30:00Z"), offset: -21_600, class: "gap" } });
  const skip = resolveLocal("America/Chicago", gap, "skip");
  assert.deepEqual(skip, { ok: true, value: { kind: "nonexistent", offsetBefore: -21_600, offsetAfter: -18_000, gapEnd: utc("2027-03-14T08:00:00Z") } });
  const reject = resolveLocal("America/Chicago", gap, "reject");
  assert.ok(!reject.ok && reject.code === "InvalidTime" && reject.details?.reason === "nonexistent");

  const overlap = { year: 2027, month: 11, day: 7, hour: 1, minute: 30, second: 0 };
  for (const mode of ["compatible", "skip"] as const) {
    assert.deepEqual(resolveLocal("America/Chicago", overlap, mode), { ok: true, value: { kind: "instant", instant: utc("2027-11-07T06:30:00Z"), offset: -18_000, class: "overlap" } });
  }
  const ambiguous = resolveLocal("America/Chicago", overlap, "reject");
  assert.ok(!ambiguous.ok && ambiguous.details?.reason === "ambiguous");
  assert.deepEqual(ambiguous.details?.instants, [utc("2027-11-07T06:30:00Z"), utc("2027-11-07T07:30:00Z")]);

  const lordHowe = resolveLocal("Australia/Lord_Howe", { year: 2027, month: 10, day: 3, hour: 2, minute: 15, second: 0 }, "skip");
  assert.deepEqual(lordHowe, { ok: true, value: { kind: "nonexistent", offsetBefore: 37_800, offsetAfter: 39_600, gapEnd: utc("2027-10-02T15:30:00Z") } });
});

test("instant to local and the offset at any instant", () => {
  const r = instantToLocal("America/Chicago", utc("2027-03-14T08:00:00Z"));
  assert.ok(r.ok);
  assert.deepEqual(r.value.civil, { year: 2027, month: 3, day: 14, hour: 3, minute: 0, second: 0 });
  assert.equal(r.value.offset, -18_000);
  assert.equal(getZone("America/Chicago")!.offsetAt(utc("2027-03-14T07:59:59Z")), -21_600);
  assert.equal(getZone("Asia/Kathmandu")!.offsetAt(utc("2027-01-01T00:00:00Z")), 20_700);
  assert.equal(getZone("America/Chicago")!.offsetAt(utc("1883-01-01T00:00:00Z")), -21_036, "LMT before 1883-11-18");
  assert.equal(getZone("America/Chicago")!.offsetAt(utc("9999-07-01T00:00:00Z")), -18_000);
  assert.equal(getZone("Australia/Sydney")!.offsetAt(utc("9999-01-01T00:00:00Z")), 39_600);
});

test("nominal days follow the wall clock across DST; exact time does not", () => {
  const ctx = {};
  assert.equal(add("20270313T120000@America/Chicago", "P1D"), "20270314T120000@America/Chicago");
  assert.equal(add("20270313T120000@America/Chicago", "PT24H"), "20270314T130000@America/Chicago");
  assert.equal(add("20271106T120000@America/Chicago", "P1D"), "20271107T120000@America/Chicago");
  assert.equal(add("20271106T120000@America/Chicago", "PT24H"), "20271107T110000@America/Chicago");
  assert.equal(add("20270307T120000@America/Chicago", "P1W"), "20270314T120000@America/Chicago");
  assert.equal(add("20270313T023000@America/Chicago", "P1D"), "20270314T033000@America/Chicago", "nonexistent wall time takes the pre-gap offset");
  assert.equal(add("20270313T013000@America/Chicago", "P1DT1H"), "20270314T033000@America/Chicago", "day first, then exact hour");
  assert.equal(add("20271106T013000@America/Chicago", "P1D"), "20271107T013000@America/Chicago");
  assert.equal(at("20271107T013000@America/Chicago"), utc("2027-11-07T06:30:00Z"), "first occurrence");
  assert.equal(add("20271107T003000@America/Chicago", "PT1H"), "20271107T013000@America/Chicago");
  assert.equal(add("20271107T013000@America/Chicago", "PT1H"), "20271107T013000@America/Chicago", "first 01:30 CDT + 1h is 01:30 CST");
  assert.deepEqual(eventBounds(v("20271107T003000@America/Chicago"), { duration: d("PT2H") }), { ok: true, value: { start: utc("2027-11-07T05:30:00Z"), end: utc("2027-11-07T07:30:00Z") } }, "busy bounds stay exact in the repeated hour");
  assert.deepEqual(instantAfter(v("20271107T013000@America/Chicago"), d("PT1H")), { ok: true, value: utc("2027-11-07T07:30:00Z") });
  assert.deepEqual(instantAfter(v("20270313"), d("P1D"), { zone: "America/Chicago" }), { ok: true, value: utc("2027-03-14T06:00:00Z") });
  assert.equal(add("20270314T120000@America/Chicago", "-P1D"), "20270313T120000@America/Chicago");
  assert.equal(add("20270313T120000Z", "P1D"), "20270314T120000Z");
  assert.equal(add("20270313T120000Z", "P1DT1H"), "20270314T130000Z");
  assert.equal(add("20270313", "P1W"), "20270320");
  assert.equal(add("20270313", "-P1D"), "20270312");
  assert.equal(add("20270313T120000", "PT24H", ctx), "20270314T120000", "floating without a zone is wall arithmetic");
  assert.equal(add("20270313T120000", "PT24H", { zone: "America/Chicago" }), "20270314T130000", "floating in an evaluation zone is elapsed time there");
  assert.equal(add("20270313T120000", "P1D", { zone: "America/Chicago" }), "20270314T120000");
  const dateHour = addDuration(v("20270313"), d("PT1H"));
  assert.ok(!dateHour.ok && dateHour.code === "InvalidTime");
});

test("differences: nominal days between DATEs, exact time otherwise", () => {
  const diff = (a: string, b: string, ctx: EvalContext = {}) => {
    const r = difference(v(a), v(b), ctx);
    assert.ok(r.ok);
    return formatDuration(r.value);
  };
  assert.equal(diff("20270313T120000@America/Chicago", "20270314T120000@America/Chicago"), "PT23H");
  assert.equal(diff("20271106T120000@America/Chicago", "20271107T120000@America/Chicago"), "PT25H");
  assert.equal(diff("20270313T120000@America/Chicago", "20270313T180000Z"), "PT0S");
  assert.equal(diff("20270314T090000@Asia/Tokyo", "20270314T090000@America/Chicago"), "PT14H");
  assert.equal(diff("20270314", "20270301"), "-P13D");
  assert.equal(diff("20270314", "20270315T000000@America/Chicago", { zone: "America/Chicago" }), "PT23H");
});

test("compare is a total order on mixed value types", () => {
  const ctx = { zone: "America/Chicago" };
  const texts = [
    "20270314T080000Z", "20270314T020000@America/Chicago", "20270314T020000", "20270314", "20270313T230000@America/Chicago",
    "20270314T050000Z", "20270314T000000", "20270314T000000@America/Chicago", "20270314T150000@Asia/Tokyo", "20270314T060000Z",
    "20270314T033000@America/Chicago", "20270314T023000@America/Chicago",
  ];
  const values = texts.map(v);
  for (const a of values) {
    assert.equal(compare(a, a, ctx), 0);
    for (const b of values) {
      assert.equal(Math.sign(compare(a, b, ctx)), -Math.sign(compare(b, a, ctx)) || 0);
      for (const c of values) if (compare(a, b, ctx) <= 0 && compare(b, c, ctx) <= 0) assert.ok(compare(a, c, ctx) <= 0);
    }
  }
  assert.deepEqual([...values].sort((a, b) => compare(a, b, ctx)).map(formatTime), [
    "20270314T050000Z",
    "20270313T230000@America/Chicago",
    "20270314",
    "20270314T000000",
    "20270314T060000Z",
    "20270314T000000@America/Chicago",
    "20270314T150000@Asia/Tokyo",
    "20270314T020000",
    "20270314T080000Z",
    "20270314T020000@America/Chicago",
    "20270314T023000@America/Chicago",
    "20270314T033000@America/Chicago",
  ]);
});

test("DTEND defaults from DURATION or the value type (RFC 5545 3.6.1, 3.8.2.5)", () => {
  const end = (start: string, spec: { end?: string; duration?: string }, ctx: EvalContext = {}) =>
    eventEnd(v(start), { ...(spec.end ? { end: v(spec.end) } : {}), ...(spec.duration ? { duration: d(spec.duration) } : {}) }, ctx);
  const ok = (r: ReturnType<typeof end>) => {
    assert.ok(r.ok);
    return formatTime(r.value);
  };
  assert.equal(ok(end("20270314", {})), "20270315", "DATE without DTEND or DURATION lasts one day");
  assert.equal(ok(end("20270314T090000@America/Chicago", {})), "20270314T090000@America/Chicago", "DATE-TIME without either ends at DTSTART");
  assert.equal(ok(end("20270313T090000@America/Chicago", { duration: "P1D" })), "20270314T090000@America/Chicago");
  assert.equal(ok(end("20270313T090000@America/Chicago", { duration: "PT24H" })), "20270314T100000@America/Chicago");
  assert.equal(ok(end("20270314", { duration: "P2D" })), "20270316");
  assert.equal(ok(end("20270314T090000@America/Chicago", { end: "20270314T160000Z" })), "20270314T160000Z", "UTC and zoned may mix");
  assert.equal(ok(end("20270314T090000@America/Chicago", { end: "20270314T090000@America/Chicago" })), "20270314T090000@America/Chicago");
  for (const [start, spec, reason] of [
    ["20270314", { duration: "PT1H" }, "DATE with a time duration"],
    ["20270314", { end: "20270315T000000Z" }, "DATE with DATE-TIME end"],
    ["20270314T090000", { end: "20270314T100000Z" }, "floating with UTC end"],
    ["20270314T090000@America/Chicago", { end: "20270314T135959Z" }, "end before start"],
    ["20270314", { end: "20270313" }, "DATE end before start"],
    ["20270314T090000Z", { duration: "-PT1H" }, "negative duration"],
    ["20270314T090000Z", { duration: "PT1H", end: "20270314T100000Z" }, "both DTEND and DURATION"],
  ] as const) {
    const r = end(start, spec);
    assert.ok(!r.ok && r.code === "InvalidTime", reason);
  }
});

test("all-day busy bounds are [local midnight, next local midnight) in the evaluation zone", () => {
  assert.deepEqual(bounds("20270314", undefined, "America/Chicago"), { start: utc("2027-03-14T06:00:00Z"), end: utc("2027-03-15T05:00:00Z"), hours: 23 });
  assert.deepEqual(bounds("20271107", undefined, "America/Chicago"), { start: utc("2027-11-07T05:00:00Z"), end: utc("2027-11-08T06:00:00Z"), hours: 25 });
  assert.equal(bounds("20271106", "20271108", "America/Chicago").hours, 49);
  assert.equal(bounds("20270315", undefined, "UTC").hours, 24);
});

test("all-day days whose midnight falls in a gap start when the gap ends", () => {
  // Santiago: DST starts at 24:00 on the first Saturday of September; ends at 24:00 on the first Saturday of April.
  assert.deepEqual(bounds("20270905", undefined, "America/Santiago"), { start: utc("2027-09-05T04:00:00Z"), end: utc("2027-09-06T03:00:00Z"), hours: 23 });
  assert.deepEqual(bounds("20270403", undefined, "America/Santiago"), { start: utc("2027-04-03T03:00:00Z"), end: utc("2027-04-04T04:00:00Z"), hours: 25 });
  // Beirut: DST starts at 00:00 on the last Sunday of March.
  assert.deepEqual(bounds("20270328", undefined, "Asia/Beirut"), { start: utc("2027-03-27T22:00:00Z"), end: utc("2027-03-28T21:00:00Z"), hours: 23 });
  // Havana: DST starts at 00:00 on the second Sunday of March and ends at 01:00 CDT, so midnight occurs twice.
  // (tzdb 2026f: Cuba stays on daylight time from March 2026 to 2027-11-07, so 2027 has no March change.)
  assert.equal(bounds("20270314", undefined, "America/Havana").hours, 24);
  assert.deepEqual(bounds("20280312", undefined, "America/Havana"), { start: utc("2028-03-12T05:00:00Z"), end: utc("2028-03-13T04:00:00Z"), hours: 23 });
  assert.deepEqual(bounds("20271107", undefined, "America/Havana"), { start: utc("2027-11-07T04:00:00Z"), end: utc("2027-11-08T05:00:00Z"), hours: 25 });
  // Havana historically: 2012-04-01 00:00 CST -> 01:00 CDT.
  assert.deepEqual(bounds("20120401", undefined, "America/Havana"), { start: utc("2012-04-01T05:00:00Z"), end: utc("2012-04-02T04:00:00Z"), hours: 23 });
  // Sao Paulo historically (2018-11-04 00:00 -> 01:00).
  assert.deepEqual(bounds("20181104", undefined, "America/Sao_Paulo"), { start: utc("2018-11-04T03:00:00Z"), end: utc("2018-11-05T02:00:00Z"), hours: 23 });
  // Samoa skipped 2011-12-30 entirely: the day is empty.
  assert.deepEqual(bounds("20111230", undefined, "Pacific/Apia"), { start: utc("2011-12-30T10:00:00Z"), end: utc("2011-12-30T10:00:00Z"), hours: 0 });
  assert.equal(bounds("20111229", undefined, "Pacific/Apia").hours, 24);
  assert.equal(bounds("20111231", undefined, "Pacific/Apia").hours, 24);
});

test("cross-zone all-day bounds", () => {
  const kiritimati = bounds("20270314", undefined, "Pacific/Kiritimati");
  const pagoPago = bounds("20270314", undefined, "Pacific/Pago_Pago");
  assert.deepEqual(kiritimati, { start: utc("2027-03-13T10:00:00Z"), end: utc("2027-03-14T10:00:00Z"), hours: 24 });
  assert.deepEqual(pagoPago, { start: utc("2027-03-14T11:00:00Z"), end: utc("2027-03-15T11:00:00Z"), hours: 24 });
  assert.ok(kiritimati.end < pagoPago.start, "the same DATE does not overlap itself across the date line");
  const tokyoMeeting = { start: at("20270314T230000@Asia/Tokyo"), end: at("20270315T000000@Asia/Tokyo") };
  const chicagoDay = bounds("20270314", undefined, "America/Chicago");
  assert.ok(tokyoMeeting.start >= chicagoDay.start && tokyoMeeting.end <= chicagoDay.end, "Tokyo late evening on the 14th is inside Chicago's 14th");
  const tokyoDay = bounds("20270314", undefined, "Asia/Tokyo");
  assert.deepEqual(tokyoDay, { start: utc("2027-03-13T15:00:00Z"), end: utc("2027-03-14T15:00:00Z"), hours: 24 });
  assert.equal((Math.min(tokyoDay.end, chicagoDay.end) - Math.max(tokyoDay.start, chicagoDay.start)) / 3600, 9, "the two 14ths share nine hours");
  assert.equal(at("20270314T090000", { zone: "Asia/Tokyo" }), utc("2027-03-14T00:00:00Z"));
  assert.equal(at("20270314T090000", { zone: "America/Chicago" }), utc("2027-03-14T14:00:00Z"));
});
