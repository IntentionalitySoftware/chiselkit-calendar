/**
 * Recurrence throughput and worst cases under the caps (not part of verify: timings depend on the
 * machine). Usage: npm run bench:recur
 */
import { LIMITS, expand, type Event } from "../src/index.ts";

const Z = "America/Chicago";
const z = (s: string) => s + "@" + Z;
const at = (y: number, m = 1, d = 1) => Date.UTC(y, m - 1, d) / 1000;

function time(run: () => number, rounds = 5): { ms: number; n: number } {
  run();
  let best = Infinity;
  let n = 0;
  for (let r = 0; r < rounds; r++) {
    const t0 = process.hrtime.bigint();
    n = run();
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return { ms: best, n };
}

function count(events: Record<string, Event>, from: number, to: number | null): number {
  const r = expand(events, { from, to }, Z);
  if (!r.ok) throw new Error(r.message);
  let n = 0;
  try {
    for (const i of r.value) n += i.to >= i.from ? 1 : 0;
  } catch (e) {
    if (!(e instanceof Error) || !("failure" in e)) throw e;
  }
  return n;
}

const typical: [string, Event, number, number][] = [
  ["weekly MO,WE,FR 09:30, 30 min, 10 years", { cal: "c", start: z("20200106T093000"), dur: "PT30M", rrule: { freq: "WEEKLY", byday: ["MO", "WE", "FR"] } }, at(2020), at(2030)],
  ["daily 08:00, 1 h, 30 years", { cal: "c", start: z("20000101T080000"), dur: "PT1H", rrule: { freq: "DAILY" } }, at(2000), at(2030)],
  ["monthly 2nd Tuesday 14:00, 50 years", { cal: "c", start: z("20000111T140000"), dur: "PT1H", rrule: { freq: "MONTHLY", byday: ["2TU"] } }, at(2000), at(2050)],
  ["monthly last weekday (BYSETPOS=-1), 50 years", { cal: "c", start: z("20000131T170000"), dur: "PT1H", rrule: { freq: "MONTHLY", byday: ["MO", "TU", "WE", "TH", "FR"], bysetpos: [-1] } }, at(2000), at(2050)],
  ["yearly all-day birthday, 200 years", { cal: "c", start: "19000315", rrule: { freq: "YEARLY" } }, at(1900), at(2100)],
  [
    "weekly with 50 EXDATEs and 50 overrides, 10 years",
    {
      cal: "c",
      start: z("20200106T093000"),
      dur: "PT30M",
      rrule: { freq: "WEEKLY", byday: ["MO"] },
      exdate: Array.from({ length: 50 }, (_, i) => z(new Date(Date.UTC(2020, 0, 6 + 14 * i)).toISOString().slice(0, 10).replace(/-/g, "") + "T093000")),
      ov: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [z(new Date(Date.UTC(2020, 0, 13 + 14 * i)).toISOString().slice(0, 10).replace(/-/g, "") + "T093000"), { start: z(new Date(Date.UTC(2020, 0, 13 + 14 * i)).toISOString().slice(0, 10).replace(/-/g, "") + "T110000") }])),
    },
    at(2020),
    at(2030),
  ],
];

console.log("Typical rules (whole window, best of 5):");
for (const [label, ev, from, to] of typical) {
  const { ms, n } = time(() => count({ e: ev }, from, to));
  console.log("  " + label + ": " + n + " instances in " + ms.toFixed(2) + " ms = " + Math.round(n / (ms / 1000)).toLocaleString("en-US") + "/s");
}

// A calendar at the event limit: 4,000 series, one month window (the M5 free/busy shape).
const calendar: Record<string, Event> = {};
for (let i = 0; i < LIMITS.maxEvents; i++) {
  const day = String(1 + (i % 28)).padStart(2, "0");
  const hour = String(8 + (i % 9)).padStart(2, "0");
  const kind = i % 10;
  calendar["e" + i] =
    kind < 6
      ? { cal: "c", start: z("202501" + day + "T" + hour + "0000"), dur: "PT1H" }
      : kind < 8
        ? { cal: "c", start: z("202401" + day + "T" + hour + "3000"), dur: "PT30M", rrule: { freq: "WEEKLY", byday: [["MO", "TU", "WE", "TH", "FR"][i % 5] as string] } }
        : kind < 9
          ? { cal: "c", start: z("202301" + day + "T" + hour + "0000"), dur: "PT15M", rrule: { freq: "DAILY", count: 2000 } }
          : { cal: "c", start: "202001" + day, rrule: { freq: "MONTHLY" } };
}
{
  const { ms, n } = time(() => count(calendar, at(2027, 3, 1), at(2027, 4, 1)), 3);
  console.log("4,000-series calendar, one month (March 2027): " + n + " instances in " + ms.toFixed(1) + " ms");
}

console.log("Worst cases under the caps:");
const worst: [string, Record<string, Event>, number, number | null][] = [
  ["instance cap: SECONDLY rule until TooManyInstances (" + LIMITS.maxInstancesPerQuery + ")", { e: { cal: "c", start: z("20270101T000000"), rrule: { freq: "SECONDLY" } } }, at(2027), null],
  ["instance cap: YEARLY rule with 86,400 times a day", { e: { cal: "c", start: z("20270101T000000"), rrule: { freq: "YEARLY", byhour: Array.from({ length: 24 }, (_, i) => i), byminute: Array.from({ length: 60 }, (_, i) => i), bysecond: Array.from({ length: 60 }, (_, i) => i), byday: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] } } }, at(2027), null],
  ["no-match guard: DAILY BYMONTH=2;BYMONTHDAY=30 (" + LIMITS.recurrenceSearchYears + " years of days)", { e: { cal: "c", start: z("20270101T090000"), rrule: { freq: "DAILY", bymonth: [2], bymonthday: [30] } } }, at(2027), null],
  ["no-match guard: SECONDLY BYMONTH=2;BYMONTHDAY=30", { e: { cal: "c", start: z("20270101T090000"), rrule: { freq: "SECONDLY", bymonth: [2], bymonthday: [30] } } }, at(2027), null],
  ["no-match guard: YEARLY BYMONTH=2;BYMONTHDAY=30", { e: { cal: "c", start: z("20270101T090000"), rrule: { freq: "YEARLY", bymonth: [2], bymonthday: [30] } } }, at(2027), null],
  ["COUNT=" + LIMITS.maxCount + " DAILY, window at its end (walks from DTSTART)", { e: { cal: "c", start: z("19000101T090000"), rrule: { freq: "DAILY", count: LIMITS.maxCount } } }, at(2173), at(2174)],
  [
    "1,000 RDATEs + 1,000 EXDATEs + 1,000 overrides on a daily series, 3 years",
    {
      e: {
        cal: "c",
        start: z("20270101T090000"),
        dur: "PT1H",
        rrule: { freq: "DAILY" },
        rdate: Array.from({ length: LIMITS.maxRdates }, (_, i) => z(new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10).replace(/-/g, "") + "T150000")),
        exdate: Array.from({ length: LIMITS.maxRdates }, (_, i) => z(new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10).replace(/-/g, "") + "T090000")),
        ov: Object.fromEntries(Array.from({ length: LIMITS.maxOverridesPerEvent }, (_, i) => [z(new Date(Date.UTC(2027, 0, 2 + i)).toISOString().slice(0, 10).replace(/-/g, "") + "T090000"), { start: z(new Date(Date.UTC(2027, 0, 2 + i)).toISOString().slice(0, 10).replace(/-/g, "") + "T120000") }])),
      },
    },
    at(2027),
    at(2030),
  ],
];
for (const [label, events, from, to] of worst) {
  const { ms, n } = time(() => count(events, from, to), 3);
  console.log("  " + label + ": " + n + " instances, " + ms.toFixed(1) + " ms");
}
