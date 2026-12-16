/**
 * RFC 5545 DURATION (section 3.3.6). Weeks and days are nominal: they follow the wall clock across
 * DST changes, so P1D can be 23 or 25 hours. Hours, minutes and seconds are exact elapsed time, so
 * PT24H is always 86,400 seconds.
 */
export type DurationValue = {
  sign: 1 | -1;
  /** Nominal weeks; kept separately only so that P2W formats back as P2W. */
  weeks: number;
  /** Nominal days. */
  days: number;
  /** Exact seconds (hours, minutes and seconds). */
  seconds: number;
};

const DURATION = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/**
 * Parse an RFC 5545 duration. Accepts the RFC grammar plus two forms real exporters write: weeks
 * combined with other parts (P1W2D) and time parts that skip a unit (PT1H30S). Rejects empty
 * designators such as "P", "PT" or "P1DT".
 */
export function parseDuration(text: string): DurationValue | undefined {
  const m = DURATION.exec(text);
  if (!m || text.endsWith("T") || text.endsWith("P")) return undefined;
  const [, sign, w, d, h, mi, s] = m;
  if (w === undefined && d === undefined && h === undefined && mi === undefined && s === undefined) return undefined;
  const n = (v: string | undefined) => (v === undefined ? 0 : Number(v));
  const weeks = n(w);
  const days = n(d);
  const seconds = n(h) * 3600 + n(mi) * 60 + n(s);
  if (!Number.isSafeInteger(weeks * 7 + days) || !Number.isSafeInteger(seconds)) return undefined;
  return { sign: sign === "-" ? -1 : 1, weeks, days, seconds };
}

export function duration(parts: { days?: number; weeks?: number; seconds?: number; negative?: boolean }): DurationValue {
  return { sign: parts.negative ? -1 : 1, weeks: parts.weeks ?? 0, days: parts.days ?? 0, seconds: parts.seconds ?? 0 };
}

/** Signed nominal days (weeks included). */
export function nominalDays(d: DurationValue): number {
  return d.sign * (d.weeks * 7 + d.days);
}

/** Signed exact seconds. */
export function exactSeconds(d: DurationValue): number {
  return d.sign * d.seconds;
}

/** Canonical RFC 5545 text (strict grammar: H [M [S]]): P2W, P1DT2H, PT25H, PT1H0M30S, PT0S. */
export function formatDuration(d: DurationValue): string {
  const sign = d.sign < 0 ? "-" : "";
  if (d.weeks && !d.days && !d.seconds) return `${sign}P${d.weeks}W`;
  const days = d.weeks * 7 + d.days;
  const h = Math.floor(d.seconds / 3600);
  const m = Math.floor((d.seconds % 3600) / 60);
  const s = d.seconds % 60;
  let time = "";
  if (h) time = `${h}H${m || s ? `${m}M${s ? `${s}S` : ""}` : ""}`;
  else if (m) time = `${m}M${s ? `${s}S` : ""}`;
  else if (s || !days) time = `${s}S`;
  return `${sign}P${days ? `${days}D` : ""}${time ? `T${time}` : ""}`;
}
