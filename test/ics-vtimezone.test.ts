import assert from "node:assert/strict";
import { test } from "node:test";
import { getZone, matchCustomZone, parseContent, parseVtimezone, vtimezoneLines, zoneNames, type CustomZone } from "../src/index.ts";

const UTC = (y: number) => Date.UTC(y, 0, 1) / 1000;

function custom(lines: string[]): CustomZone {
  const p = parseContent(["BEGIN:VCALENDAR", ...lines, "END:VCALENDAR"].join("\r\n"));
  assert.ok(p.ok);
  const z = parseVtimezone(p.value.calendars[0]?.comps[0] as never);
  assert.ok(typeof z !== "string", String(z));
  return z;
}

test("generated VTIMEZONEs reproduce every zone's offsets (all 344 zones, 1970-2060 and 2026-2060)", () => {
  let points = 0;
  for (const name of zoneNames()) {
    const zone = getZone(name);
    assert.ok(zone);
    for (const fromYear of [1970, 2026]) {
      const lines = vtimezoneLines(name, fromYear, 2060);
      const def = custom(lines);
      const from = UTC(fromYear);
      // The first observance starts at or before the range, so no reader has to guess the offset before it.
      const dtstart = lines.find((l) => l.startsWith("DTSTART:")) as string;
      const fromOffset = lines.find((l) => l.startsWith("TZOFFSETFROM:")) as string;
      const sign = fromOffset[13] === "-" ? -1 : 1;
      const offset = sign * (+fromOffset.slice(14, 16) * 3600 + +fromOffset.slice(16, 18) * 60 + +(fromOffset.slice(18, 20) || 0));
      const d = dtstart.slice(8);
      const onset = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(9, 11), +d.slice(11, 13), +d.slice(13, 15)) / 1000 - offset;
      assert.ok(onset <= from, `${name}: first observance after ${fromYear}`);
      const to = UTC(2060);
      const at = [from];
      for (const [t] of zone.changes(from, to)) at.push(t - 1, t);
      for (let t = from; t < to; t += 86400 * 29) at.push(t);
      for (const t of at) {
        assert.equal(def.offsetAt(t), zone.offsetAt(t), `${name} from ${fromYear} at ${new Date(t * 1000).toISOString()}`);
        points++;
      }
    }
  }
  assert.ok(points > 500_000);
});

test("generated VTIMEZONEs are compact: footer rules as RRULEs, one observance when nothing changes", () => {
  const chicago = vtimezoneLines("America/Chicago", 2026, 2040);
  assert.deepEqual(chicago, [
    "BEGIN:VTIMEZONE", "TZID:America/Chicago",
    "BEGIN:STANDARD", "DTSTART:20251102T020000", "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0600", "TZNAME:CST", "END:STANDARD",
    "BEGIN:DAYLIGHT", "DTSTART:20260308T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU", "TZOFFSETFROM:-0600", "TZOFFSETTO:-0500", "TZNAME:CDT", "END:DAYLIGHT",
    "END:VTIMEZONE",
  ]);
  const nuuk = vtimezoneLines("America/Nuuk", 2026, 2040).join("\n");
  assert.match(nuuk, /RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=SA;BYMONTHDAY=24,25,26,27,28,29,30/);
  assert.equal(vtimezoneLines("Asia/Tokyo", 2026, 2040).filter((l) => l.startsWith("BEGIN:")).length, 2);
});

test("property: every zone's own rules, presented as an anonymous VTIMEZONE, match a zone with identical offsets", () => {
  for (const name of zoneNames()) {
    const lines = vtimezoneLines(name, 2024, 2040).map((l) => (l.startsWith("TZID:") ? "TZID:Anonymous" : l));
    const def = custom(lines);
    const match = matchCustomZone(def, 2025, 2028, 2026);
    assert.ok(match, name);
    assert.equal(match.exact, true, name);
    const a = getZone(name);
    const b = getZone(match.zone);
    assert.ok(a && b);
    assert.deepEqual(b.changes(UTC(2025) - 1, UTC(2029)), a.changes(UTC(2025) - 1, UTC(2029)), `${name} -> ${match.zone}`);
    assert.equal(b.offsetAt(UTC(2025)), a.offsetAt(UTC(2025)));
  }
});
