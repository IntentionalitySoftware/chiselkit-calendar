// Latency of the businessTime functions for typical calls and at the published limits (docs/business-measure.json).
// Not a gate: timings depend on the machine. Run: node scripts/business-measure.ts
import { writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { LIMITS } from "../src/limits.ts";
import { businessTime, type BusinessQuery } from "../src/business.ts";
import { utf8Length } from "../src/canonical.ts";
import { at } from "./lib/common.ts";
import { US_HOLIDAYS } from "../test/business-fixtures.ts";

const C = "America/Chicago";
const us = { zone: C, ics: [US_HOLIDAYS] };

/** A holiday overlay near maxIcsBytes: dated all-day closures, 2007-2046. */
function bigOverlay(): { ics: string; events: number } {
  const head = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//chiselkit//measure//EN"];
  const lines = [...head];
  let n = 0;
  let bytes = 0;
  for (let d = Date.UTC(2007, 0, 1) / 86_400_000; ; d += 1) {
    const date = new Date(d * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
    const ev = ["BEGIN:VEVENT", "UID:closure-" + n + "@measure.example", "DTSTAMP:20260101T000000Z", "DTSTART;VALUE=DATE:" + date, "SUMMARY:Site closure " + n, "TRANSP:TRANSPARENT", "END:VEVENT"].join("\r\n");
    if (bytes + utf8Length(ev) + 40 > LIMITS.maxIcsBytes) break;
    lines.push(ev);
    bytes += utf8Length(ev) + 2;
    n++;
    d += 5;
  }
  lines.push("END:VCALENDAR", "");
  return { ics: lines.join("\r\n"), events: n };
}
const big = bigOverlay();
const holidays = Array.from({ length: LIMITS.maxHolidays }, (_, i) => new Date((Date.UTC(2006, 0, 1) / 86_400_000 + i * 3) * 86_400_000).toISOString().slice(0, 10).replaceAll("-", ""));

const CASES: [string, object][] = [
  ["typical: isBusinessDay (US overlay)", { op: "isBusinessDay", calendar: us, date: "20261224" }],
  ["typical: addBusinessDays 10 (US overlay)", { op: "addBusinessDays", calendar: us, date: "20261218", days: 10 }],
  ["typical: businessDaysBetween one quarter", { op: "businessDaysBetween", calendar: us, from: "20270101", to: "20270401" }],
  ["typical: addWorkingTime PT16H", { op: "addWorkingTime", calendar: us, instant: "20270312T150000@" + C, duration: "PT16H" }],
  ["typical: workingTimeBetween one month", { op: "workingTimeBetween", calendar: us, from: "20270301", to: "20270401" }],
  ["typical: nextBusinessInstant", { op: "nextBusinessInstant", calendar: us, instant: "20261224T130000@" + C }],
  ["typical: workingSpans one week", { op: "workingSpans", calendar: us, window: { from: "20261221", to: "20261228" } }],
  ["limit: addBusinessDays maxBusinessDays (5,000, US overlay)", { op: "addBusinessDays", calendar: us, date: "20261218", days: LIMITS.maxBusinessDays }],
  ["limit: addBusinessDays -5,000 (US overlay)", { op: "addBusinessDays", calendar: us, date: "20461218", days: -LIMITS.maxBusinessDays }],
  ["limit: businessDaysBetween maxBusinessSearchDays (7,320 days)", { op: "businessDaysBetween", calendar: us, from: "20260101", to: "20460115" }],
  ["limit: workingTimeBetween 7,320 days", { op: "workingTimeBetween", calendar: us, from: "20260101", to: "20460115" }],
  ["limit: addWorkingTime about 19.5 years of hours (PT40000H)", { op: "addWorkingTime", calendar: us, instant: "20260101T000000@" + C, duration: "PT40000H" }],
  ["limit: workingSpans maxWorkingSpansDays (366 days)", { op: "workingSpans", calendar: us, window: { from: "20270101", to: "20280102" } }],
  ["limit: search horizon exhausted (QueryTooLarge)", { op: "nextBusinessInstant", calendar: { zone: "UTC", windows: [{ days: ["MO"], from: "0900", to: "1000" }], ics: ["BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//x//EN\r\nBEGIN:VEVENT\r\nUID:m\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20000103\r\nRRULE:FREQ=WEEKLY;BYDAY=MO\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"] }, instant: "20261218T000000Z" }],
  ["limit: maxHolidays (10,000 dates), addBusinessDays 250", { op: "addBusinessDays", calendar: { zone: C, holidays }, date: "20261218", days: 250 }],
  ["limit: overlay at maxIcsBytes (" + big.events + " closures), isBusinessDay", { op: "isBusinessDay", calendar: { zone: C, ics: [big.ics] }, date: "20261224" }],
  ["limit: overlay at maxIcsBytes, addBusinessDays 1,000", { op: "addBusinessDays", calendar: { zone: C, ics: [big.ics] }, date: "20261218", days: 1000 }],
  ["limit: 16 overlays (US holidays x16), addBusinessDays 250", { op: "addBusinessDays", calendar: { zone: C, ics: Array(LIMITS.maxHolidayOverlays).fill(US_HOLIDAYS) }, date: "20261218", days: 250 }],
];

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] as number; };
const rows = [];
for (const [name, q] of CASES) {
  const first = performance.now();
  const r = businessTime(q as BusinessQuery);
  const cold = performance.now() - first;
  const runs: number[] = [];
  const deadline = performance.now() + 1500;
  while (runs.length < 5 || (runs.length < 50 && performance.now() < deadline)) {
    const t = performance.now();
    businessTime(q as BusinessQuery);
    runs.push(performance.now() - t);
  }
  rows.push({ name, outcome: r.ok ? "ok" : r.code, firstMs: +cold.toFixed(2), medianMs: +median(runs).toFixed(2), maxMs: +Math.max(...runs).toFixed(2), runs: runs.length });
  console.log(name.padEnd(70), (r.ok ? "ok" : r.code).padEnd(14), "median", median(runs).toFixed(2), "ms");
}
writeFileSync(at("docs", "business-measure.json"), JSON.stringify({ node: process.version, cpu: cpus()[0]?.model ?? "unknown", cores: cpus().length, note: "Single-threaded wall time per call, in process (no Brain, no Worker). firstMs includes JIT warm-up.", cases: rows }, null, 2) + "\n");
