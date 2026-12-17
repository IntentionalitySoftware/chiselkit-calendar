import type { Event, Override, RdateValue } from "../../src/index.ts";
import type { Period, RuleVector, SetVector } from "../../scripts/lib/recur-corpus.ts";
import { rruleFromText } from "./rrule-text.ts";

/** Oracle vector values to the kit's compact CalTime: wall times carry the vector's zone, DATE and UTC values stay as written. */
export function calTime(value: string, zone: string | undefined): string {
  return value.length > 8 && !value.endsWith("Z") && zone ? value + "@" + zone : value;
}

export function vectorEvent(v: RuleVector | SetVector | { dtstart: string; zone?: string; rrule?: string; rdate?: (string | Period)[]; exdate?: string[] }): Event {
  const z = v.zone;
  const ev: Event = { cal: "c", start: calTime(v.dtstart, z) };
  if (v.rrule) ev.rrule = rruleFromText(v.rrule);
  if (v.rdate) ev.rdate = v.rdate.map((r): RdateValue => (typeof r === "string" ? calTime(r, z) : "end" in r ? { start: calTime(r.start, z), end: calTime(r.end, z) } : { start: calTime(r.start, z), dur: r.dur }));
  if (v.exdate) ev.exdate = v.exdate.map((x) => calTime(x, z));
  if ("kind" in v && v.kind === "set") {
    if (v.dtend) ev.end = calTime(v.dtend, z);
    if (v.duration) ev.dur = v.duration;
    if (v.overrides) {
      ev.ov = {};
      for (const o of v.overrides) {
        const ov: Override = { start: calTime(o.start, z) };
        if (o.end) ov.end = calTime(o.end, z);
        if (o.dur) ov.dur = o.dur;
        if (o.range) ov.range = o.range;
        if (o.status) ov.status = o.status;
        ev.ov[calTime(o.rid, z)] = ov;
      }
    }
  }
  return ev;
}

export const utcText = (s: number) => new Date(s * 1000).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
export const strip = (t: string) => t.split("@")[0] as string;
