// A team artifact near maxEvents for the free/busy and slot-finding measurement: 10 people in Chicago, London
// and Kolkata with their own calendars and working hours, 3 rooms, about 395 series each (daily stand-ups,
// weekly and monthly meetings with attendees and rooms, a year of one-off meetings with every PARTSTAT,
// STATUS and TRANSP, all-day events). Seeded and deterministic.
import { LIMITS, calendarKit, canonicalBytes, emptyState, type Edit, type Event, type State } from "../../src/index.ts";
import { rng } from "./recur-corpus.ts";

export const TEAM_ZONES = ["America/Chicago", "America/Chicago", "America/Chicago", "America/Chicago", "Europe/London", "Europe/London", "Europe/London", "Asia/Kolkata", "Asia/Kolkata", "Asia/Kolkata"] as const;
export const PEOPLE = TEAM_ZONES.map((_, i) => `mailto:person${i}@acme.example`);
export const ROOMS = ["room-a", "room-b", "room-c"];

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const DAYS = ["MO", "TU", "WE", "TH", "FR"] as const;

export function buildTeam(target = LIMITS.maxEvents - 40): State {
  const r = rng("chiselkit-calendar/m5/measure/1", "team");
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const edits: Edit[] = [
    ...ROOMS.map((id): Edit => ({ op: "addResource", id, resource: { name: id, kind: "room", capacity: 8 } })),
    ...PEOPLE.flatMap((p, i): Edit[] => [
      { op: "addCalendar", id: `cal${i}`, calendar: { name: `Person ${i}`, owner: p } },
      { op: "setAvailability", owner: p, availability: { zone: TEAM_ZONES[i] as string, windows: [{ days: [...DAYS], from: "0900", to: "1700" }] } },
    ]),
  ];
  const others = (i: number, n: number) => {
    const out = new Set<string>();
    while (out.size < n) {
      const j = int(0, PEOPLE.length - 1);
      if (j !== i) out.add(PEOPLE[j] as string);
    }
    return [...out].map((addr) => ({ addr, ps: pick(["ACCEPTED", "ACCEPTED", "ACCEPTED", "NEEDS-ACTION", "TENTATIVE", "DECLINED"] as const) }));
  };
  const perPerson = Math.floor(target / PEOPLE.length);
  let n = 0;
  for (const [i, owner] of PEOPLE.entries()) {
    const zone = TEAM_ZONES[i] as string;
    const at = (month: number, day: number, h: number, m: number) => `2027${pad(month)}${pad(day)}T${pad(h)}${pad(m)}00@${zone}`;
    const add = (e: Omit<Event, "cal" | "org">) => edits.push({ op: "createEvent", uid: `m5-${i}-${n++}@acme.example`, event: { cal: `cal${i}`, org: owner, ...e } as Event });
    add({ start: at(1, 4, 9, 30), dur: "PT15M", title: "Stand-up", rrule: { freq: "WEEKLY", byday: [...DAYS] }, att: others(i, 4), res: [ROOMS[i % 3] as string] });
    for (let k = 0; k < 20; k++) {
      const e: Omit<Event, "cal" | "org"> = { start: at(1, int(4, 8), int(9, 16), pick([0, 30])), dur: pick(["PT30M", "PT45M", "PT1H"]), title: `Weekly ${k}`, rrule: { freq: "WEEKLY", interval: pick([1, 1, 2]), byday: [pick(DAYS)] }, att: others(i, int(1, 4)) };
      if (r() < 0.3) e.res = [pick(ROOMS)];
      if (r() < 0.2) e.exdate = [e.start.replace(/^202701\d\d/, `202703${pad(int(8, 19))}`)];
      if (r() < 0.3) (e.rrule as NonNullable<Event["rrule"]>).count = int(10, 60);
      add(e);
    }
    for (let k = 0; k < 5; k++) add({ start: at(1, int(4, 28), int(9, 16), 0), dur: "PT1H", title: `Monthly ${k}`, rrule: { freq: "MONTHLY", byday: [`${int(1, 4)}${pick(DAYS)}`] }, att: others(i, int(2, 6)) });
    for (let k = 0; k < 2; k++) add({ start: `2027${pad(int(1, 12))}${pad(int(1, 28))}`, title: `Holiday ${k}`, transp: "TRANSPARENT" });
    const singles = perPerson - 28;
    for (let k = 0; k < singles; k++) {
      const e: Omit<Event, "cal" | "org"> = { start: at(int(1, 12), int(1, 28), int(8, 17), pick([0, 15, 30, 45])), dur: pick(["PT30M", "PT30M", "PT1H", "PT1H", "PT90M", "PT2H"]), title: `Meeting ${k}`, loc: "https://meet.example/abc-defg" };
      const a = others(i, int(0, 3));
      if (a.length) e.att = a;
      if (r() < 0.2) e.res = [pick(ROOMS)];
      const x = r();
      if (x < 0.1) e.status = "TENTATIVE";
      else if (x < 0.15) e.status = "CANCELLED";
      else if (x < 0.25) e.transp = "TRANSPARENT";
      add(e);
    }
  }
  const applied = calendarKit.apply(emptyState("America/Chicago"), edits, { clockMs: Date.UTC(2026, 11, 16, 12), seed: "1", timeZone: "UTC" });
  if (!applied.ok) throw new Error(`${applied.code} ${JSON.stringify(applied.details)}`);
  const s = applied.value.state;
  const bytes = canonicalBytes(s);
  if (bytes > LIMITS.maxStateBytes) throw new Error(`team state is ${bytes} bytes`);
  return s;
}

const C = "America/Chicago";
const WINDOW = { from: `20270308T000000@${C}`, to: `20270322T000000@${C}` };
/** The measured reads: two weeks across the US DST change, 15-minute step. */
export const TEAM_QUERIES = {
  freeBusy: { read: "freeBusy", who: [...PEOPLE, ...ROOMS], window: WINDOW },
  findSlots: { read: "findSlots", window: WINDOW, duration: "PT1H", required: [PEOPLE[0], PEOPLE[4]], optional: PEOPLE.filter((_, i) => i !== 0 && i !== 4), resources: [{ anyOf: ROOMS }], bufferAfter: "PT10M", step: "PT15M", preferred: [{ from: "1000", to: "1200" }], maxResults: 10 },
  findSlotsAllRequired: { read: "findSlots", window: WINDOW, duration: "PT30M", required: PEOPLE, resources: [{ anyOf: ROOMS }], step: "PT15M", maxResults: 100 },
} as const;
