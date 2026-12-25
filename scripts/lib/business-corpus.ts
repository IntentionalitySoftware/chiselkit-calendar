// Seeded corpus for the business-day differential oracle (scripts/business-oracle.ts, test/business-oracle.test.ts).
// Each case is a weekend mask, holidays and one day-math question. Holidays reach the kit three ways (an
// explicit list, a .ics overlay of all-day events, and yearly RRULE events in an overlay); the oracle always
// gets the plain dates, computed here without the engine.

export type BusinessCase = {
  id: string;
  zone: string;
  /** numpy weekmask, Monday first: "1" is a business day. */
  weekmask: string;
  /** Plain ISO dates for numpy. */
  holidays: string[];
  /** How the kit receives the holidays. */
  via: "list" | "ics" | "yearly";
  op: "offset" | "count";
  date?: string;
  days?: number;
  from?: string;
  to?: string;
  inclusive?: boolean;
};

export const SEED = 20261225;
const ZONES = ["America/Chicago", "Europe/London", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Auckland", "America/Sao_Paulo", "UTC", "Asia/Dubai"];
const MASK_DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (d: number) => new Date(d * 86_400_000).toISOString().slice(0, 10);
const day = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 86_400_000;
export const compact = (isoDate: string) => isoDate.replaceAll("-", "");

export function businessCorpus(n = 4000): BusinessCase[] {
  const rand = rng(SEED);
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
  const out: BusinessCase[] = [];
  const lo = day(2024, 1, 1);
  const hi = day(2031, 12, 31);
  for (let i = 0; i < n; i++) {
    let weekmask = "";
    do {
      const style = rand();
      weekmask = style < 0.5 ? "1111100" : style < 0.6 ? "1111001" : style < 0.7 ? "0111110" : Array.from({ length: 7 }, () => (rand() < 0.6 ? "1" : "0")).join("");
    } while (!weekmask.includes("1"));
    const via = (["list", "ics", "yearly"] as const)[i % 3] as BusinessCase["via"];
    const holidays = new Set<string>();
    if (via === "yearly") {
      for (let k = int(1, 6); k > 0; k--) {
        const m = int(1, 12);
        const d = int(1, 28);
        for (let y = 2020; y <= 2036; y++) holidays.add(iso(day(y, m, d)));
      }
    } else for (let k = int(0, 80); k > 0; k--) holidays.add(iso(int(lo - 400, hi + 400)));
    const base: BusinessCase = { id: "b" + i, zone: ZONES[int(0, ZONES.length - 1)] as string, weekmask, holidays: [...holidays].sort(), via, op: i % 4 === 3 ? "count" : "offset" };
    if (base.op === "offset") {
      base.date = iso(int(lo, hi));
      base.days = rand() < 0.05 ? 0 : (rand() < 0.5 ? -1 : 1) * int(1, rand() < 0.9 ? 40 : 300);
    } else {
      const a = int(lo, hi);
      base.from = iso(a);
      base.to = iso(a + int(-500, 500));
      base.inclusive = rand() < 0.4;
    }
    out.push(base);
  }
  return out;
}

const icsDoc = (events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//chiselkit//business oracle//EN", ...events, "END:VCALENDAR", ""].join("\r\n");

/** The kit's businessTime query for a case. */
export function kitQuery(c: BusinessCase): Record<string, unknown> {
  const days = MASK_DAYS.filter((_, i) => c.weekmask[i] === "1");
  const weekend = MASK_DAYS.filter((_, i) => c.weekmask[i] === "0");
  const calendar: Record<string, unknown> = { zone: c.zone, windows: [{ days, from: "0830", to: "1645" }], ...(weekend.length ? { weekend } : {}) };
  if (c.via === "list") calendar.holidays = c.holidays.map(compact);
  else if (c.via === "ics")
    calendar.ics = [icsDoc(c.holidays.map((h, k) => ["BEGIN:VEVENT", "UID:h" + k, "DTSTAMP:20260101T000000Z", "DTSTART;VALUE=DATE:" + compact(h), "SUMMARY:Holiday " + k, "TRANSP:TRANSPARENT", "END:VEVENT"].join("\r\n")))];
  else {
    const rules = [...new Set(c.holidays.map((h) => h.slice(5)))].sort();
    calendar.ics = [icsDoc(rules.map((md, k) => ["BEGIN:VEVENT", "UID:y" + k, "DTSTAMP:20260101T000000Z", "DTSTART;VALUE=DATE:2020" + md.replace("-", ""), "RRULE:FREQ=YEARLY;UNTIL=20361231", "SUMMARY:Yearly " + k, "END:VEVENT"].join("\r\n")))];
  }
  return c.op === "offset"
    ? { op: "addBusinessDays", calendar, date: compact(c.date as string), days: c.days }
    : { op: "businessDaysBetween", calendar, from: compact(c.from as string), to: compact(c.to as string), ...(c.inclusive ? { inclusive: true } : {}) };
}

/** The kit's answer for a case in the oracle's form (ISO date or count). */
export function kitAnswer(c: BusinessCase, value: { date?: string; days?: number }): string | number {
  if (c.op === "count") return value.days as number;
  const d = value.date as string;
  return d.slice(0, 4) + "-" + d.slice(4, 6) + "-" + d.slice(6, 8);
}
