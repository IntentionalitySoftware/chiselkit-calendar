// Builds the largest .ics file under a byte budget by repeating a corpus file's VEVENTs (fresh UIDs,
// unchanged content), keeping its calendar properties and VTIMEZONEs once. Used by the size
// measurement and the throughput bench, so both run on realistic shapes.
import { readFileSync } from "node:fs";
import { decodeIcs, foldLine, parseContent, utf8Length } from "../../src/index.ts";
import { at } from "./common.ts";

export const SHAPES = { google: ["google.ics"], outlook: ["outlook-desktop.ics", "outlook-web.ics"], apple: ["apple.ics"], mixed: ["google.ics", "outlook-desktop.ics", "outlook-web.ics", "apple.ics"] } as const;

type Parts = { head: string[]; zones: string[][]; events: string[][][] };

function parts(file: string): Parts {
  const text = decodeIcs(readFileSync(at("vectors", "ics", file)));
  if (!text.ok) throw new Error(text.message);
  const parsed = parseContent(text.value);
  if (!parsed.ok) throw new Error(parsed.message);
  const { lines, calendars } = parsed.value;
  const cal = calendars[0]!;
  const slice = (first: number, last: number) => lines.slice(first, last + 1).map((l) => l.text);
  const byUid = new Map<string, string[][]>();
  const zones: string[][] = [];
  for (const c of cal.comps) {
    if (c.name === "VTIMEZONE") zones.push(slice(c.first, c.last));
    if (c.name !== "VEVENT") continue;
    const uid = c.props.find((p) => p.name === "UID")?.value ?? "";
    byUid.set(uid, [...(byUid.get(uid) ?? []), slice(c.first, c.last)]);
  }
  return { head: cal.props.map((p) => p.text), zones, events: [...byUid.values()] };
}

/** The largest file of whole series (master + overrides) that fits maxBytes. */
export function fill(shape: keyof typeof SHAPES, maxBytes: number): { ics: string; series: number } {
  const sources = SHAPES[shape].map(parts);
  const head = ["BEGIN:VCALENDAR", ...(sources[0] as Parts).head];
  const seen = new Set<string>();
  for (const s of sources) for (const z of s.zones) if (!seen.has(z[1] as string)) {
    seen.add(z[1] as string);
    head.push(...z);
  }
  const render = (lines: string[]) => lines.map(foldLine).join("\r\n") + "\r\n";
  let out = render(head);
  const tail = render(["END:VCALENDAR"]);
  let bytes = utf8Length(out) + utf8Length(tail);
  let series = 0;
  for (let round = 0; ; round++) {
    for (const s of sources) {
      for (const group of s.events) {
        const block = render(group.flatMap((ev) => ev.map((l) => (/^UID[;:]/i.test(l) ? `${l}-r${round}` : l))));
        const size = utf8Length(block);
        if (bytes + size > maxBytes) return { ics: out + tail, series };
        out += block;
        bytes += size;
        series++;
      }
    }
  }
}
