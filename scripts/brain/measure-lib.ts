// Workloads shared by the measurement and the heap probe.
import { calendarKit, emptyState, type Edit, type State } from "../../src/index.ts";
import { fill } from "../lib/ics-fill.ts";
import { NOW, SEED } from "./hosts.ts";

const inputs = { clockMs: NOW, seed: SEED, timeZone: "UTC" };
const C = "America/Chicago";

export function build(pages: number[], extra = 0): State {
  let s = emptyState(C);
  const edits: Edit[] = [{ op: "addResource", id: "room-a", resource: { name: "Room A", kind: "room", capacity: 8 } }];
  pages.forEach((_, i) => edits.push({ op: "addCalendar", id: `cal${i}`, calendar: { name: `Calendar ${i}` } }));
  edits.push({ op: "createEvent", uid: "standup@acme.example", event: { cal: "cal0", start: `20270104T093000@${C}`, dur: "PT15M", title: "Stand-up", rrule: { freq: "WEEKLY", byday: ["MO", "TU", "WE", "TH", "FR"] }, res: ["room-a"] } });
  let r = calendarKit.apply(s, edits, inputs);
  if (!r.ok) throw new Error(r.code);
  s = r.value.state;
  for (const [i, bytes] of pages.entries()) {
    const { ics } = fill("mixed", bytes - 20_000);
    const imported = calendarKit.apply(s, [{ op: "importIcs", cal: `cal${i}`, ics: ics.replace(/^(UID[;:][^\r\n]*)/gm, `$1-p${i}`) }], inputs);
    if (!imported.ok) throw new Error(`${imported.code} ${JSON.stringify(imported.details)}`);
    s = imported.value.state;
  }
  for (let i = 0; i < extra; i++) {
    const c = calendarKit.apply(s, [{ op: "createEvent", uid: `pad-${i}@acme.example`, event: { cal: "cal0", start: `20270301T100000@${C}`, dur: "PT30M", title: `Padding meeting ${i}`, desc: "x".repeat(400) } }], inputs);
    if (!c.ok) break;
    s = c.value.state;
  }
  return s;
}

/** Edit i of a realistic agent workload: instance move, series retitle, one-off create, cancel. */
export function edit(i: number): Edit[] {
  const feb = [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 15, 16, 17, 18, 19, 22, 23, 24, 25, 26];
  const jan = [4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 18, 19, 20, 21, 22, 25, 26, 27, 28, 29];
  const d = (n: number) => String(n).padStart(2, "0");
  const rid = `202701${d(jan[i % jan.length] as number)}T093000@${C}`;
  const fday = d(feb[i % feb.length] as number);
  switch (i % 4) {
    case 0:
      return [{ op: "moveInstance", uid: "standup@acme.example", recurrenceId: `202702${fday}T093000@${C}`, start: `202702${fday}T111500@${C}` }];
    case 1:
      return [{ op: "updateEvent", uid: "standup@acme.example", scope: "series", patch: { title: `Stand-up v${i}` } }];
    case 2:
      return [{ op: "createEvent", uid: `one-off-${i}@acme.example`, event: { cal: "cal0", start: `20270310T${String(8 + (i % 9)).padStart(2, "0")}0000@${C}`, dur: "PT30M", title: `One-off ${i}`, res: ["room-a"] } }];
    default:
      return [{ op: "updateEvent", uid: "standup@acme.example", scope: "instance", recurrenceId: rid, patch: { desc: `notes ${i}` } }];
  }
}


/** About 500 series from the mixed export corpus (a busy personal calendar). */
export const buildTypical = () => build([500_000]);
/** Three full 1 MB imports plus padding: just under maxStateBytes. */
export const buildAtLimit = () => build([1_000_000, 1_000_000, 1_000_000], 400);
