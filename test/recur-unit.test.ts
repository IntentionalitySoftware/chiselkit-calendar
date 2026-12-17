import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ExpansionError, LIMITS, expand, expandAll, splitSeries, type Event, type Instance } from "../src/index.ts";
import { rruleFromText } from "./recur/rrule-text.ts";
import { strip, utcText, vectorEvent } from "./recur/vector-event.ts";

const CHI = "America/Chicago";
const at = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(9, 11) || 0, +s.slice(11, 13) || 0, +s.slice(13, 15) || 0) / 1000;
const ALL = { from: at("19000101T000000"), to: at("21000101T000000") };
function run(ev: Event, zone = CHI, window: { from: number | string; to: number | string | null } = ALL): Instance[] {
  const r = expandAll({ e: ev }, window, zone);
  assert.ok(r.ok, !r.ok ? r.code + " " + r.message : "");
  return r.value;
}
const starts = (xs: Instance[]) => xs.map((x) => strip(x.start));
const ev = (start: string, rrule?: string, extra: Partial<Event> = {}): Event => ({ cal: "c", start, ...(rrule ? { rrule: rruleFromText(rrule) } : {}), ...extra });

test("D1/D1a worked cases (oracle/adapter_cases.json) hold in the kit", () => {
  const cases = JSON.parse(readFileSync(new URL("../oracle/adapter_cases.json", import.meta.url), "utf8")) as { vector: { zone: string; dtstart: string; rrule?: string; rdate?: string[]; exdate?: string[] }; expect: string[][] }[];
  for (const c of cases) {
    const got = run(vectorEvent(c.vector), c.vector.zone).map((i) => [strip(i.start), utcText(i.from)]);
    assert.deepEqual(got, c.expect, JSON.stringify(c.vector));
  }
});

test("O2: a BYDAY list mixing plain and ordinal days is a union (dateutil returns nothing)", () => {
  const got = starts(run(ev("20270101T090000@" + CHI, "FREQ=MONTHLY;BYDAY=MO,1FR;COUNT=7")));
  assert.deepEqual(got, ["20270101T090000", "20270104T090000", "20270111T090000", "20270118T090000", "20270125T090000", "20270201T090000", "20270205T090000"]);
});

test("O3: WEEKLY BYSETPOS counts over the whole WKST week, including DTSTART's week", () => {
  // Week of Wed 2027-01-06 is Mon 4 .. Sun 10: positions over {MO 4, WE 6, FR 8}; BYSETPOS=1 is Mon 4 (before DTSTART), so the first instance after DTSTART is Mon 11.
  const got = starts(run(ev("20270106T090000@" + CHI, "FREQ=WEEKLY;BYDAY=MO,WE,FR;BYSETPOS=1;COUNT=3")));
  assert.deepEqual(got, ["20270106T090000", "20270111T090000", "20270118T090000"]);
});

test("UNTIL forms: UTC, DATE (whole local day, U1), floating (DTSTART zone, U2), DATE series", () => {
  const z = "@" + CHI;
  assert.deepEqual(starts(run(ev("20270301T090000" + z, "FREQ=DAILY;UNTIL=20270303T150000Z"))), ["20270301T090000", "20270302T090000", "20270303T090000"]);
  assert.deepEqual(starts(run(ev("20270301T090000" + z, "FREQ=DAILY;UNTIL=20270303T145959Z"))), ["20270301T090000", "20270302T090000"]);
  assert.deepEqual(starts(run(ev("20270301T190000" + z, "FREQ=DAILY;UNTIL=20270303"))), ["20270301T190000", "20270302T190000", "20270303T190000"]);
  assert.deepEqual(starts(run(ev("20270301T090000" + z, "FREQ=DAILY;UNTIL=20270303T090000"))), ["20270301T090000", "20270302T090000", "20270303T090000"]);
  assert.deepEqual(starts(run(ev("20270301", "FREQ=DAILY;UNTIL=20270303"))), ["20270301", "20270302", "20270303"]);
  assert.deepEqual(starts(run(ev("20270301", "FREQ=DAILY;UNTIL=20270302T235959Z"))), ["20270301", "20270302"]);
});

test("invalid dates are skipped, not clamped (RFC 5545 §3.3.10)", () => {
  assert.deepEqual(starts(run(ev("20270131T090000@" + CHI, "FREQ=MONTHLY;COUNT=4"))), ["20270131T090000", "20270331T090000", "20270531T090000", "20270731T090000"]);
  assert.deepEqual(starts(run(ev("20240229", "FREQ=YEARLY;COUNT=3"))), ["20240229", "20280229", "20320229"]);
});

test("a rule that never matches ends with a typed error instead of spinning", () => {
  const r = expand({ e: ev("20270101T090000@" + CHI, "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30") }, ALL, CHI);
  assert.ok(r.ok);
  const t0 = performance.now();
  assert.throws(() => [...r.value], (e: unknown) => e instanceof ExpansionError && e.failure.code === "InvalidRecurrence" && e.failure.details?.reason === "noMatch");
  assert.ok(performance.now() - t0 < 500);
  const all = expandAll({ e: ev("20270101T090000@" + CHI, "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30") }, ALL, CHI);
  assert.ok(!all.ok && all.code === "InvalidRecurrence");
  // Sparse but real: Feb 29 on a Monday recurs every 28 or 40 years.
  assert.deepEqual(starts(run(ev("20160229T090000@" + CHI, "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;BYDAY=MO;COUNT=3"))), ["20160229T090000", "20440229T090000", "20720229T090000"]);
  // Statically unreachable sub-daily parts are refused up front.
  const s = expand({ e: ev("20270101T090000@" + CHI, "FREQ=HOURLY;INTERVAL=4;BYHOUR=2,3") }, ALL, CHI);
  assert.ok(!s.ok && s.code === "InvalidRecurrence");
});

test("the per-query instance cap is a typed error; iteration is lazy", () => {
  const minutely = ev("20270101T000000@" + CHI, "FREQ=MINUTELY");
  const capped = expandAll({ e: minutely }, ALL, CHI);
  assert.ok(!capped.ok && capped.code === "TooManyInstances" && capped.details?.max === LIMITS.maxInstancesPerQuery);
  const lazy = expand({ e: minutely }, { from: at("20270101T000000"), to: null }, CHI);
  assert.ok(lazy.ok);
  const first: string[] = [];
  for (const i of lazy.value) {
    first.push(strip(i.start));
    if (first.length === 3) break;
  }
  assert.deepEqual(first, ["20270101T000000", "20270101T000100", "20270101T000200"]);
  // Far windows seek instead of iterating from DTSTART.
  const far = run(ev("19700101T093000@" + CHI, "FREQ=SECONDLY"), CHI, { from: at("20270615T143000"), to: at("20270615T143003") });
  assert.deepEqual(starts(far), ["20270615T093000", "20270615T093001", "20270615T093002"]);
});

test("order is (instant, UID, RECURRENCE-ID) across series", () => {
  const r = expandAll(
    { b: ev("20270301T090000@" + CHI, "FREQ=DAILY;COUNT=2"), a: ev("20270301T150000Z", "FREQ=DAILY;COUNT=2"), c: ev("20270301T100000@America/New_York", "FREQ=DAILY;COUNT=2") },
    ALL,
    CHI,
  );
  assert.ok(r.ok);
  assert.deepEqual(r.value.map((i) => i.uid), ["a", "b", "c", "a", "b", "c"]);
});

test("floating and all-day series resolve in the evaluation zone (T1, T3) and keep their instance set", () => {
  const floating = ev("20270313T023000", "FREQ=DAILY;COUNT=3");
  const chi = run(floating, CHI);
  const tokyo = run(floating, "Asia/Tokyo");
  assert.deepEqual(starts(chi), ["20270313T023000", "20270314T023000", "20270315T023000"]);
  assert.deepEqual(starts(tokyo), starts(chi));
  // 02:30 on 2027-03-14 does not exist in Chicago: §3.3.5 places it with the pre-gap offset.
  assert.equal(utcText((chi[1] as Instance).from), "20270314T083000Z");
  const allDay = run(ev("20271106", "FREQ=DAILY;COUNT=2"), CHI);
  assert.deepEqual(allDay.map((i) => (i.to - i.from) / 3600), [24, 25]);
  const santiago = run(ev("20260905", "FREQ=DAILY;COUNT=2"), "America/Santiago");
  assert.deepEqual(santiago.map((i) => (i.to - i.from) / 3600), [24, 23]);
});

test("RDATE (DATE-TIME, PERIOD, in a gap), EXDATE (incl. DATE on a timed series) and provenance", () => {
  const e = ev("20270308T023000@" + CHI, "FREQ=DAILY;COUNT=4", {
    dur: "PT1H",
    rdate: ["20270314T023000@" + CHI, { start: "20270320T120000@" + CHI, end: "20270320T150000@" + CHI }, { start: "20270321T120000@" + CHI, dur: "PT2H" }],
    exdate: ["20270309"],
  });
  const got = run(e);
  assert.deepEqual(got.map((i) => [strip(i.start), utcText(i.from), (i.to - i.from) / 60, i.source.kind]), [
    ["20270308T023000", "20270308T083000Z", 60, "rrule"],
    ["20270310T023000", "20270310T083000Z", 60, "rrule"],
    ["20270311T023000", "20270311T083000Z", 60, "rrule"],
    ["20270314T023000", "20270314T083000Z", 60, "rdate"],
    ["20270320T120000", "20270320T170000Z", 180, "rdate"],
    ["20270321T120000", "20270321T170000Z", 120, "rdate"],
  ]);
  assert.deepEqual(got.map((i) => i.source), [{ kind: "rrule", n: 0 }, { kind: "rrule", n: 2 }, { kind: "rrule", n: 3 }, { kind: "rdate", index: 0 }, { kind: "rdate", index: 1 }, { kind: "rdate", index: 2 }]);
  assert.deepEqual(run(ev("20270308T090000@" + CHI)).map((i) => i.source), [{ kind: "single" }]);
});

test("overrides: moved, retimed, cancelled, orphan, EXDATE wins, THISANDFUTURE", () => {
  const z = "@" + CHI;
  const e = ev("20270301T090000" + z, "FREQ=DAILY;COUNT=8", {
    end: "20270301T100000" + z,
    exdate: ["20270303T090000" + z],
    ov: {
      ["20270302T090000" + z]: { start: "20270310T150000" + z, end: "20270310T153000" + z },
      ["20270303T090000" + z]: { start: "20270303T120000" + z },
      ["20270304T090000" + z]: { start: "20270304T090000" + z, status: "CANCELLED" },
      ["20270305T093000" + z]: { start: "20270305T160000" + z },
      ["20270306T090000" + z]: { start: "20270306T110000" + z, end: "20270306T113000" + z, range: "THISANDFUTURE" },
    },
  });
  const got = run(e).map((i) => [strip(i.recurrenceId), strip(i.start), strip(i.end), i.source.kind, i.future ?? ""]);
  assert.deepEqual(got, [
    ["20270301T090000", "20270301T090000", "20270301T100000", "rrule", ""],
    ["20270304T090000", "20270304T090000", "20270304T090000", "override", ""],
    ["20270305T090000", "20270305T090000", "20270305T100000", "rrule", ""],
    ["20270305T093000", "20270305T160000", "20270305T160000", "override", ""],
    ["20270306T090000", "20270306T110000", "20270306T113000", "override", ""],
    ["20270307T090000", "20270307T110000", "20270307T113000", "rrule", "20270306T090000" + z],
    ["20270308T090000", "20270308T110000", "20270308T113000", "rrule", "20270306T090000" + z],
    ["20270302T090000", "20270310T150000", "20270310T153000", "override", ""],
  ]);
});

test("splitSeries: COUNT and UNTIL heads, tail UID and link, UnknownInstance", () => {
  const z = "@" + CHI;
  const counted = ev("20270301T090000" + z, "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10", { exdate: ["20270303T090000" + z, "20270317T090000" + z], ov: { ["20270315T090000" + z]: { start: "20270315T100000" + z } } });
  const r = splitSeries("s", counted, "20270310T090000" + z);
  assert.ok(r.ok);
  assert.equal(r.value.head?.rrule?.count, 3);
  assert.equal(r.value.tail.rrule?.count, 7);
  assert.equal(r.value.tail.start, "20270310T090000" + z);
  assert.equal(r.value.tailUid, "s_R20270310T090000");
  assert.deepEqual(r.value.head?.exdate, ["20270303T090000" + z]);
  assert.deepEqual(r.value.tail.exdate, ["20270317T090000" + z]);
  assert.deepEqual(Object.keys(r.value.tail.ov ?? {}), ["20270315T090000" + z]);
  assert.deepEqual(r.value.tail.x, ["RELATED-TO;RELTYPE=SIBLING:s"]);
  const open = splitSeries("s", ev("20270301T090000" + z, "FREQ=DAILY"), "20270305T090000" + z);
  assert.ok(open.ok);
  assert.equal(open.value.head?.rrule?.until, "20270305T145959Z");
  const first = splitSeries("s", counted, "20270301T090000" + z);
  assert.ok(first.ok && first.value.head === null);
  const missing = splitSeries("s", counted, "20270302T090000" + z);
  assert.ok(!missing.ok && missing.code === "UnknownInstance");
  const excluded = splitSeries("s", counted, "20270303T090000" + z);
  assert.ok(!excluded.ok && excluded.code === "UnknownInstance");
});
