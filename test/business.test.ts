import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LIMITS,
  addBusinessDays,
  addWorkingTime,
  businessDaysBetween,
  calendarKit,
  describe,
  emptyState,
  getZone,
  isBusinessDay,
  nextBusinessInstant,
  previousBusinessInstant,
  readCalendar,
  workingSpans,
  workingTimeBetween,
  type Edit,
  type State,
  type WorkCalendar,
} from "../src/index.ts";
import { US_HOLIDAYS, chicago, ics, allDay } from "./business-fixtures.ts";

function ok(r: any): any {
  if (!r.ok) assert.fail(r.code + ": " + r.message + " " + JSON.stringify(r.details));
  return r.value;
}
function fails(r: any, code: string, reason?: string): void {
  assert.equal(r.ok, false, "expected " + code + ", got " + JSON.stringify(r.value));
  assert.equal(r.code, code, r.message);
  if (reason !== undefined) assert.equal(r.details?.reason ?? r.details?.limit, reason);
}

test("ten business days after Friday 2026-12-18 in Chicago, across Christmas and New Year's Day", () => {
  const r = ok(addBusinessDays({ calendar: chicago, date: "20261218", days: 10 }));
  assert.deepEqual(r, {
    date: "20270105",
    holidaysSkipped: [
      { date: "20261225", names: ["Christmas Day"] },
      { date: "20270101", names: ["New Year's Day"] },
    ],
  });
  // The cancelled closure on 2027-01-04 closes nothing; Christmas Eve's half day still counts.
  assert.equal(ok(businessDaysBetween({ calendar: chicago, from: "20261218", to: "20270105" })).days, 10);
  assert.equal(ok(businessDaysBetween({ calendar: chicago, from: "20261218", to: "20270105", inclusive: true })).days, 11);
  assert.equal(ok(businessDaysBetween({ calendar: chicago, from: "20270105", to: "20261218", inclusive: true })).days, -11);
  assert.equal(ok(businessDaysBetween({ calendar: chicago, from: "20270105", to: "20261218" })).days, -10);
  assert.equal(ok(addBusinessDays({ calendar: chicago, date: "20270105", days: -10 })).date, "20261218");
  // WORKDAY roll rules from a non-business start: the start is never counted.
  assert.deepEqual(ok(addBusinessDays({ calendar: chicago, date: "20261226", days: 0 })), { date: "20261226", holidaysSkipped: [] });
  assert.equal(ok(addBusinessDays({ calendar: chicago, date: "20261226", days: 1 })).date, "20261228");
  assert.equal(ok(addBusinessDays({ calendar: chicago, date: "20261226", days: -1 })).date, "20261224");
  assert.equal(ok(addBusinessDays({ calendar: chicago, date: "20261225", days: 1 })).date, "20261228");
});

test("16 working hours from Friday 2027-03-12 15:00 Chicago, across the change to daylight time", () => {
  // Fri 15:00-17:00 (2 h), Mon 09:00-17:00 (8 h), Tue 09:00-15:00 (6 h). 15:00 is 21:00Z on CST and 20:00Z on CDT.
  assert.deepEqual(ok(addWorkingTime({ calendar: chicago, instant: "20270312T150000@America/Chicago", duration: "PT16H" })), { local: "20270316T150000@America/Chicago", utc: "20270316T200000Z" });
  assert.deepEqual(ok(workingTimeBetween({ calendar: chicago, from: "20270312T150000@America/Chicago", to: "20270316T150000@America/Chicago" })), { seconds: 16 * 3600, duration: "PT16H" });
  assert.equal(ok(addWorkingTime({ calendar: chicago, instant: "20270316T150000@America/Chicago", duration: "-PT16H" })).local, "20270312T150000@America/Chicago");
  // Both transition days of a 09:00-17:00 week are 8 exact hours.
  assert.deepEqual(ok(workingTimeBetween({ calendar: chicago, from: "20270308", to: "20270315" })), { seconds: 40 * 3600, duration: "PT40H" });
  const always: WorkCalendar = { zone: "America/Chicago", windows: [{ days: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"], from: "0000", to: "2400" }] };
  assert.equal(ok(workingTimeBetween({ calendar: always, from: "20270314", to: "20270315" })).seconds, 23 * 3600);
  assert.equal(ok(workingTimeBetween({ calendar: always, from: "20271107", to: "20271108" })).seconds, 25 * 3600);
  // A night shift over the gap is an hour shorter, over the repeated hour an hour longer (AV1).
  const night: WorkCalendar = { zone: "America/Chicago", windows: [{ days: ["SU"], from: "0000", to: "0600" }] };
  assert.equal(ok(workingTimeBetween({ calendar: night, from: "20270314", to: "20270315" })).seconds, 5 * 3600);
  assert.equal(ok(workingTimeBetween({ calendar: night, from: "20271107", to: "20271108" })).seconds, 7 * 3600);
});

test("isBusinessDay: workday, half-day closure, holiday, weekend and a rule-generated holiday", () => {
  assert.deepEqual(ok(isBusinessDay({ calendar: chicago, date: "20261223" })), { date: "20261223", businessDay: true, reason: "workday", holidays: [], workingSeconds: 8 * 3600 });
  assert.deepEqual(ok(isBusinessDay({ calendar: chicago, date: "20261224" })), { date: "20261224", businessDay: true, reason: "workday", holidays: ["Christmas Eve (half day)"], workingSeconds: 3 * 3600 });
  assert.deepEqual(ok(isBusinessDay({ calendar: chicago, date: "20261225" })), { date: "20261225", businessDay: false, reason: "holiday", holidays: ["Christmas Day"], workingSeconds: 0 });
  assert.deepEqual(ok(isBusinessDay({ calendar: chicago, date: "20261226" })), { date: "20261226", businessDay: false, reason: "weekend", holidays: [], workingSeconds: 0 });
  assert.equal(ok(isBusinessDay({ calendar: chicago, date: "20271125" })).reason, "holiday");
  assert.deepEqual(ok(isBusinessDay({ calendar: chicago, date: "20270531" })).holidays, ["Memorial Day"]);
});

test("observed days come only from the data: a weekend holiday moves nothing unless the overlay says so", () => {
  // Christmas 2027 is a Saturday; the yearly rule does not invent an observed Friday.
  assert.equal(ok(isBusinessDay({ calendar: chicago, date: "20271224" })).businessDay, true);
  assert.equal(ok(isBusinessDay({ calendar: chicago, date: "20271227" })).businessDay, true);
  const observedIcs = ics(allDay("xmas-2027-observed", "Christmas Day (observed)", "20271224"));
  const observed = { ...chicago, ics: [US_HOLIDAYS, observedIcs], holidays: ["20270705"] };
  assert.deepEqual(ok(isBusinessDay({ calendar: observed, date: "20271224" })), { date: "20271224", businessDay: false, reason: "holiday", holidays: ["Christmas Day (observed)", "Christmas Eve (half day)"], workingSeconds: 0 });
  assert.equal(ok(isBusinessDay({ calendar: observed, date: "20270705" })).reason, "holiday");
});

test("weekend mask: Sunday-to-Thursday week, and a mask that removes window days", () => {
  const dubai: WorkCalendar = { zone: "Asia/Dubai", weekend: ["FR", "SA"] };
  assert.equal(ok(isBusinessDay({ calendar: dubai, date: "20261227" })).reason, "workday");
  assert.equal(ok(isBusinessDay({ calendar: dubai, date: "20261225" })).reason, "weekend");
  assert.equal(ok(addBusinessDays({ calendar: dubai, date: "20261224", days: 1 })).date, "20261227");
  const masked: WorkCalendar = { zone: "UTC", windows: [{ days: ["MO", "TU", "WE", "TH", "FR", "SA"], from: "0800", to: "1200" }], weekend: ["SA", "SU"] };
  assert.equal(ok(isBusinessDay({ calendar: masked, date: "20261226" })).reason, "weekend");
  assert.equal(ok(workingTimeBetween({ calendar: masked, from: "20261221", to: "20261228" })).seconds, 20 * 3600);
});

test("next and previous business instants", () => {
  const next = (at: string) => ok(nextBusinessInstant({ calendar: chicago, instant: at })).local;
  const prev = (at: string) => ok(previousBusinessInstant({ calendar: chicago, instant: at })).local;
  assert.equal(next("20261224T130000@America/Chicago"), "20261228T090000@America/Chicago");
  assert.equal(next("20261224T100000@America/Chicago"), "20261224T100000@America/Chicago");
  assert.equal(next("20261224T120000@America/Chicago"), "20261228T090000@America/Chicago");
  assert.equal(prev("20261228T080000@America/Chicago"), "20261224T120000@America/Chicago");
  assert.equal(prev("20261224T120000@America/Chicago"), "20261224T120000@America/Chicago");
  assert.equal(prev("20261224T100000@America/Chicago"), "20261224T100000@America/Chicago");
  assert.equal(prev("20261224T090000@America/Chicago"), "20261224T090000@America/Chicago");
  assert.equal(prev("20261224T085959@America/Chicago"), "20261223T170000@America/Chicago");
});

test("cross-zone: a Chicago deadline given and viewed in other zones", () => {
  // A London colleague asks at 16:00 London time on Friday for 8 Chicago working hours.
  const r = ok(addWorkingTime({ calendar: chicago, instant: "20270115T160000@Europe/London", duration: "PT8H", viewZone: "Asia/Kolkata" }));
  // 16:00 London is 10:00 Chicago: Fri 10:00-17:00 (7 h), then Monday 18 January is Martin Luther King Jr. Day.
  assert.deepEqual(r, { local: "20270119T100000@America/Chicago", utc: "20270119T160000Z", view: "20270119T213000@Asia/Kolkata" });
  const n = ok(nextBusinessInstant({ calendar: chicago, instant: "20270116T120000Z", viewZone: "Europe/London" }));
  assert.deepEqual(n, { local: "20270119T090000@America/Chicago", utc: "20270119T150000Z", view: "20270119T150000@Europe/London" });
  const s = ok(workingSpans({ calendar: chicago, window: { from: "20261224", to: "20261225" }, viewZone: "Europe/London" }));
  assert.deepEqual(s.spans, [{ from: "20261224T090000@America/Chicago", to: "20261224T120000@America/Chicago", viewFrom: "20261224T150000@Europe/London", viewTo: "20261224T180000@Europe/London" }]);
});

test("addWorkingTime: span ends, skipped time, closures and negative durations", () => {
  const at = (s: string, d = "PT8H") => ok(addWorkingTime({ calendar: chicago, instant: s, duration: d })).local;
  assert.equal(at("20261221T090000@America/Chicago"), "20261221T170000@America/Chicago");
  assert.equal(at("20261221T130000@America/Chicago"), "20261222T130000@America/Chicago");
  assert.equal(at("20261219T100000@America/Chicago"), "20261221T170000@America/Chicago");
  assert.equal(at("20261224T090000@America/Chicago"), "20261228T140000@America/Chicago");
  assert.equal(at("20261228T140000@America/Chicago", "-PT8H"), "20261224T090000@America/Chicago");
  assert.equal(at("20261222T090000@America/Chicago", "-PT8H"), "20261221T090000@America/Chicago");
  assert.equal(ok(addWorkingTime({ calendar: chicago, instant: 1_766_300_000, duration: "PT0S" })).utc, "20251221T065320Z");
  fails(addWorkingTime({ calendar: chicago, instant: "20261221", duration: "P1D" }), "InvalidQuery", "nominalDuration");
});

test("workingSpans lists spans and named closures", () => {
  assert.deepEqual(ok(workingSpans({ calendar: chicago, window: { from: "20261224", to: "20261226" } })), {
    zone: "America/Chicago",
    spans: [{ from: "20261224T090000@America/Chicago", to: "20261224T120000@America/Chicago" }],
    closures: [
      { from: "20261224T120000@America/Chicago", to: "20261224T170000@America/Chicago", name: "Christmas Eve (half day)" },
      { from: "20261225T000000@America/Chicago", to: "20261226T000000@America/Chicago", name: "Christmas Day" },
    ],
    seconds: 3 * 3600,
  });
});

const inputs = { clockMs: Date.UTC(2026, 11, 16, 12), seed: "1", timeZone: "UTC" };
function stored(): State {
  const edits: Edit[] = [
    { op: "addCalendar", id: "holidays", calendar: { name: "US holidays" } },
    { op: "importIcs", cal: "holidays", ics: US_HOLIDAYS },
    { op: "setAvailability", owner: "mailto:maya@acme.example", availability: { zone: "Europe/London", windows: [{ days: ["MO", "TU", "WE", "TH"], from: "0800", to: "1600" }] } },
  ];
  const r = calendarKit.apply(emptyState("America/Chicago"), edits, inputs);
  if (!r.ok) assert.fail(r.code + " " + JSON.stringify(r.details));
  return r.value.state;
}

test("the businessTime read: stored holiday calendars and an owner's working hours", () => {
  const s = stored();
  const read = (q: object) => readCalendar(s, { read: "businessTime", ...q });
  assert.deepEqual(ok(read({ op: "addBusinessDays", calendar: { holidayCals: ["holidays"] }, date: "20261218", days: 10 })), ok(addBusinessDays({ calendar: chicago, date: "20261218", days: 10 })));
  // Maya works Monday to Thursday in London; US holidays still close her days when overlaid.
  const maya = { owner: "mailto:maya@acme.example", holidayCals: ["holidays"] };
  assert.deepEqual(ok(read({ op: "isBusinessDay", calendar: maya, date: "20261126" })), { date: "20261126", businessDay: false, reason: "holiday", holidays: ["Thanksgiving"], workingSeconds: 0 });
  assert.deepEqual(ok(read({ op: "isBusinessDay", calendar: maya, date: "20261218" })).reason, "nonWorkingDay");
  assert.deepEqual(ok(read({ op: "addWorkingTime", calendar: maya, instant: "20261221T150000@Europe/London", duration: "PT2H" })), { local: "20261222T090000@Europe/London", utc: "20261222T090000Z" });
  fails(read({ op: "isBusinessDay", calendar: { holidayCals: ["nope"] }, date: "20261225" }), "UnknownCalendar");
  fails(read({ op: "isBusinessDay", calendar: { owner: "mailto:nobody@acme.example" }, date: "20261225" }), "InvalidQuery", "unknownOwner");
  fails(read({ op: "nope", calendar: {}, date: "20261225" }), "InvalidQuery");
  fails(isBusinessDay({ calendar: { zone: "UTC", holidayCals: ["holidays"] }, date: "20261225" }), "InvalidQuery", "needsState");
  const d = ok(describe(s, 4000));
  assert.ok((d.reads as string[]).includes("businessTime"));
});

test("errors and limits", () => {
  fails(isBusinessDay({ calendar: chicago, date: "2026-12-24" }), "InvalidQuery");
  fails(isBusinessDay({ calendar: {}, date: "20261224" }), "InvalidQuery", "zone");
  fails(isBusinessDay({ calendar: { zone: "Mars/Olympus" }, date: "20261224" }), "InvalidZone");
  fails(nextBusinessInstant({ calendar: chicago, instant: "20261224T100000Z", viewZone: "Mars/Olympus" }), "InvalidZone");
  fails(isBusinessDay({ calendar: { zone: "UTC", windows: [] }, date: "20261224" }), "InvalidQuery", "noWorkingTime");
  fails(isBusinessDay({ calendar: { zone: "UTC", weekend: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] }, date: "20261224" }), "InvalidQuery", "noWorkingTime");
  fails(isBusinessDay({ calendar: { zone: "UTC", ics: ["not a calendar"] }, date: "20261224" }), "IcsParseError");
  fails(isBusinessDay({ calendar: { zone: "UTC", ics: ["x".repeat(LIMITS.maxIcsBytes + 1)] }, date: "20261224" }), "IcsTooLarge");
  fails(isBusinessDay({ calendar: { zone: "UTC", ics: Array(LIMITS.maxHolidayOverlays + 1).fill(US_HOLIDAYS) }, date: "20261224" }), "QueryTooLarge", "overlays");
  fails(isBusinessDay({ calendar: { zone: "UTC", holidays: Array(LIMITS.maxHolidays + 1).fill("20261225") }, date: "20261224" }), "QueryTooLarge", "holidays");
  fails(isBusinessDay({ calendar: { zone: "UTC", holidays: ["20260230"] }, date: "20261224" }), "InvalidTime");
  fails(addBusinessDays({ calendar: chicago, date: "20261218", days: LIMITS.maxBusinessDays + 1 }), "QueryTooLarge", "days");
  fails(businessDaysBetween({ calendar: chicago, from: "19000101", to: "20261218" }), "QueryTooLarge", "window");
  fails(workingTimeBetween({ calendar: chicago, from: "19000101", to: "20261218" }), "QueryTooLarge", "window");
  fails(workingSpans({ calendar: chicago, window: { from: "20260101", to: "20270201" } }), "QueryTooLarge", "window");
  fails(workingSpans({ calendar: chicago, window: { from: "20260101", to: "20260101" } }), "InvalidQuery", "window");
  // Every working day closed: searches stop at the horizon instead of looping.
  const closed: WorkCalendar = { zone: "UTC", windows: [{ days: ["MO"], from: "0900", to: "1000" }], ics: [ics(allDay("mondays", "Closed", "20000103", "FREQ=WEEKLY;BYDAY=MO"))] };
  fails(addBusinessDays({ calendar: closed, date: "20261218", days: 1 }), "QueryTooLarge", "searchDays");
  fails(nextBusinessInstant({ calendar: closed, instant: "20261218T000000Z" }), "QueryTooLarge", "searchDays");
  fails(previousBusinessInstant({ calendar: closed, instant: "20261218T000000Z" }), "QueryTooLarge", "searchDays");
  fails(addWorkingTime({ calendar: closed, instant: "20261218T000000Z", duration: "PT1H" }), "QueryTooLarge", "searchDays");
  // At the limit: 5,000 business days is about 19 years and answers.
  assert.equal(ok(addBusinessDays({ calendar: chicago, date: "20261218", days: LIMITS.maxBusinessDays })).date.length, 8);
});

// ---- Minute-level brute force: local time from the zone's offset at each minute, closures from plain day checks. ----

function rng(seed: number) {
  return () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
}
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(2, 4));
const ymd = (d: number) => new Date(d * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");

test("working-time functions match a minute-level brute force across DST days (Chicago, London, Kolkata, Lord Howe)", () => {
  const rand = rng(7);
  const zones = ["America/Chicago", "Europe/London", "Asia/Kolkata", "Australia/Lord_Howe"];
  const shapes: WorkCalendar["windows"][] = [
    [{ days: ["MO", "TU", "WE", "TH", "FR"], from: "0900", to: "1700" }],
    [{ days: ["SA", "SU"], from: "0130", to: "0315" }, { days: ["SU", "MO", "WE"], from: "2200", to: "2400" }, { days: ["SU"], from: "0000", to: "0600" }],
    [{ days: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"], from: "0000", to: "2400" }],
  ];
  // Starts a few days before each zone's DST changes in 2027 (both hemispheres) and an ordinary week.
  const anchors = ["20270310", "20270325", "20270401", "20270930", "20271028", "20271105", "20270614"].map((d) => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) / 1000);
  let cases = 0;
  for (const zone of zones)
    for (const windows of shapes) {
      const z = getZone(zone)!;
      const holidayDays = new Set<number>();
      const cal: WorkCalendar = { zone, windows: windows!, holidays: [] };
      for (const anchor of anchors) {
        const from = anchor + Math.floor((rand() * 86_400) / 60) * 60;
        const to = from + 6 * 86_400 + Math.floor((rand() * 86_400) / 60) * 60;
        // One random holiday inside each range.
        const hol = Math.floor((from + rand() * (to - from)) / 86_400);
        holidayDays.add(hol);
        cal.holidays = [...holidayDays].map(ymd);
        const working = (t: number) => {
          const local = z.toLocal(t);
          const day = Math.floor(local / 86_400);
          if (holidayDays.has(day)) return false;
          const wd = WD[(((day + 4) % 7) + 7) % 7];
          const min = Math.floor((local - day * 86_400) / 60);
          return windows!.some((w) => w.days.includes(wd as never) && min >= hm(w.from) && min < hm(w.to));
        };
        const minutes: number[] = [];
        for (let t = from; t < to; t += 60) if (working(t)) minutes.push(t);
        assert.equal(ok(workingTimeBetween({ calendar: cal, from, to })).seconds, minutes.length * 60, zone + " " + from);
        if (minutes.length) {
          const k = 1 + Math.floor(rand() * (minutes.length - 1));
          // The end of the k-th working minute after from.
          const want = (minutes[k - 1] as number) + 60;
          const got = ok(addWorkingTime({ calendar: cal, instant: from, duration: "PT" + k + "M" })).utc;
          const sec = Date.UTC(+got.slice(0, 4), +got.slice(4, 6) - 1, +got.slice(6, 8), +got.slice(9, 11), +got.slice(11, 13), +got.slice(13, 15)) / 1000;
          assert.equal(sec, want, zone + " add " + k + "m from " + from);
          const nb = ok(nextBusinessInstant({ calendar: cal, instant: from })).utc;
          const first = minutes[0] as number;
          const nsec = Date.UTC(+nb.slice(0, 4), +nb.slice(4, 6) - 1, +nb.slice(6, 8), +nb.slice(9, 11), +nb.slice(11, 13), +nb.slice(13, 15)) / 1000;
          assert.equal(nsec, first, zone + " next from " + from);
        }
        cases++;
      }
    }
  assert.equal(cases, zones.length * shapes.length * anchors.length);
});

test("properties: round trips, additivity and monotonicity", () => {
  const rand = rng(23);
  const cal = chicago;
  const day0 = Date.UTC(2026, 0, 1) / 86_400_000;
  const business = (d: number) => ok(isBusinessDay({ calendar: cal, date: ymd(d) })).businessDay as boolean;
  const add = (d: string, n: number) => ok(addBusinessDays({ calendar: cal, date: d, days: n })).date as string;
  for (let i = 0; i < 150; i++) {
    const d = day0 + Math.floor(rand() * 1500);
    const n = 1 + Math.floor(rand() * 40);
    const m = 1 + Math.floor(rand() * 40);
    const r = add(ymd(d), n);
    if (business(d)) assert.equal(add(r, -n), ymd(d), "round trip " + ymd(d) + " " + n);
    assert.equal(add(add(ymd(d), n), m), add(ymd(d), n + m), "additive " + ymd(d));
    assert.equal(add(add(ymd(d), -n), -m), add(ymd(d), -n - m), "additive back " + ymd(d));
    assert.ok(add(ymd(d + 1), n) >= r, "monotonic in date");
    assert.ok(add(ymd(d), n + 1) > r, "strictly monotonic in n");
  }
  const t0 = Date.UTC(2026, 0, 1) / 1000;
  const work = (at: number, minutes: number) => ok(addWorkingTime({ calendar: cal, instant: at, duration: (minutes < 0 ? "-" : "") + "PT" + Math.abs(minutes) + "M" })).utc as string;
  const sec = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(9, 11), +s.slice(11, 13), +s.slice(13, 15)) / 1000;
  for (let i = 0; i < 150; i++) {
    const at = t0 + Math.floor(rand() * 1500 * 1440) * 60;
    const a = 1 + Math.floor(rand() * 3000);
    const b = 1 + Math.floor(rand() * 3000);
    assert.equal(work(sec(work(at, a)), b), work(at, a + b), "additive working time");
    assert.ok(sec(work(at, a + b)) > sec(work(at, a)), "monotonic working time");
    const back = sec(work(sec(work(at, a)), -a));
    const next = sec(ok(nextBusinessInstant({ calendar: cal, instant: at })).utc);
    assert.equal(back, next, "minus undoes plus up to the roll to the next working instant");
    assert.equal(ok(workingTimeBetween({ calendar: cal, from: at, to: sec(work(at, a)) })).seconds, a * 60);
  }
});
