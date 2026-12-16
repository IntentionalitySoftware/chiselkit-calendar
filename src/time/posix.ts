import { SECONDS_PER_DAY, daysFromCivil, daysInMonth, isLeapYear, weekday } from "./civil.ts";

/**
 * POSIX TZ strings as written in TZif v2+ footers (RFC 8536 section 3.3, with the v3 extension of
 * transition times from -167 to 167 hours). Offsets here are seconds east of UTC.
 */
export type PosixRule = { kind: "M"; month: number; week: number; day: number; time: number } | { kind: "J" | "N"; day: number; time: number };
export type PosixTz = { std: number; dst?: { offset: number; start: PosixRule; end: PosixRule } };

export function parsePosixTz(text: string): PosixTz | undefined {
  let i = 0;
  const name = (): boolean => {
    if (text[i] === "<") {
      const close = text.indexOf(">", i);
      if (close < 0) return false;
      i = close + 1;
      return true;
    }
    const start = i;
    while (i < text.length && /[A-Za-z]/.test(text[i] as string)) i++;
    return i - start >= 3;
  };
  const hms = (signed: boolean, max: number): number | undefined => {
    let sign = 1;
    if (signed && (text[i] === "+" || text[i] === "-")) sign = text[i++] === "-" ? -1 : 1;
    const parts: number[] = [];
    for (;;) {
      const m = /^\d+/.exec(text.slice(i));
      if (!m) return undefined;
      parts.push(Number(m[0]));
      i += m[0].length;
      if (parts.length === 3 || text[i] !== ":") break;
      i++;
    }
    const [h = 0, mi = 0, s = 0] = parts;
    if (h > max || mi > 59 || s > 59) return undefined;
    return sign * (h * 3600 + mi * 60 + s);
  };
  const rule = (): PosixRule | undefined => {
    let r: PosixRule;
    if (text[i] === "M") {
      const m = /^M(\d+)\.(\d)\.(\d)/.exec(text.slice(i));
      if (!m) return undefined;
      i += m[0].length;
      r = { kind: "M", month: Number(m[1]), week: Number(m[2]), day: Number(m[3]), time: 7200 };
      if (r.month < 1 || r.month > 12 || r.week < 1 || r.week > 5 || r.day > 6) return undefined;
    } else {
      const julian = text[i] === "J";
      if (julian) i++;
      const m = /^\d+/.exec(text.slice(i));
      if (!m) return undefined;
      i += m[0].length;
      r = { kind: julian ? "J" : "N", day: Number(m[0]), time: 7200 };
      if (julian ? r.day < 1 || r.day > 365 : r.day > 365) return undefined;
    }
    if (text[i] === "/") {
      i++;
      const time = hms(true, 167);
      if (time === undefined) return undefined;
      r.time = time;
    }
    return r;
  };

  if (!name()) return undefined;
  const stdWest = hms(true, 24);
  if (stdWest === undefined) return undefined;
  const std = 0 - stdWest;
  if (i === text.length) return { std };
  if (!name()) return undefined;
  let dstOffset = std + 3600;
  if (text[i] !== "," && i < text.length) {
    const west = hms(true, 24);
    if (west === undefined) return undefined;
    dstOffset = 0 - west;
  }
  if (text[i] !== ",") return undefined;
  i++;
  const start = rule();
  if (!start || text[i] !== ",") return undefined;
  i++;
  const end = rule();
  if (!end || i !== text.length) return undefined;
  return { std, dst: { offset: dstOffset, start, end } };
}

/** Local seconds (since 1970-01-01T00:00) at which a rule fires in the given year. */
export function ruleLocalSeconds(rule: PosixRule, year: number): number {
  let days: number;
  if (rule.kind === "M") {
    const first = daysFromCivil(year, rule.month, 1);
    let day = first + ((rule.day - weekday(first) + 7) % 7) + (rule.week - 1) * 7;
    const last = first + daysInMonth(year, rule.month) - 1;
    while (day > last) day -= 7;
    days = day;
  } else if (rule.kind === "J") {
    days = daysFromCivil(year, 1, 1) + rule.day - 1 + (isLeapYear(year) && rule.day >= 60 ? 1 : 0);
  } else {
    days = daysFromCivil(year, 1, 1) + rule.day;
  }
  return days * SECONDS_PER_DAY + rule.time;
}

/** The (at most two) offset changes the footer makes in a year, as [utc instant, offset after] sorted by instant. */
export function footerTransitions(tz: PosixTz, year: number): [number, number][] {
  if (!tz.dst) return [];
  const start = ruleLocalSeconds(tz.dst.start, year) - tz.std;
  const end = ruleLocalSeconds(tz.dst.end, year) - tz.dst.offset;
  const out: [number, number][] = [
    [start, tz.dst.offset],
    [end, tz.std],
  ];
  return out.sort((a, b) => a[0] - b[0]);
}
