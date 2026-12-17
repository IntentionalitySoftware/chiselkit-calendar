/**
 * Canonical JSON as Brain's canonical() writes it (sorted object keys, no whitespace, JSON.stringify
 * scalars) and its UTF-8 length. Used to enforce maxStateBytes before Brain sees a state.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (item === undefined) continue;
    parts.push(JSON.stringify(key) + ":" + canonicalJson(item));
  }
  return "{" + parts.join(",") + "}";
}

/** UTF-8 byte length of a string (a lone surrogate counts 3 bytes, as an encoder writes U+FFFD). */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** utf8Length(canonicalJson(value)), counted while walking the value so no state-sized string is built. */
export function canonicalBytes(value: unknown): number {
  if (value === null || typeof value !== "object") {
    const text = JSON.stringify(value);
    return text === undefined ? 0 : utf8Length(text);
  }
  if (Array.isArray(value)) {
    let n = 2 + Math.max(0, value.length - 1);
    for (const item of value) n += canonicalBytes(item);
    return n;
  }
  const record = value as Record<string, unknown>;
  let n = 2;
  let first = true;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const item = record[key];
    if (item === undefined) continue;
    n += (first ? 0 : 1) + utf8Length(JSON.stringify(key)) + 1 + canonicalBytes(item);
    first = false;
  }
  return n;
}
