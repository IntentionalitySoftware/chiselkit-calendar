import { failure, type Outcome } from "../errors.ts";

/** A property parameter. Values are decoded: quotes removed and RFC 6868 caret escapes applied. */
export type Param = { name: string; values: string[] };

/** One unfolded content line (RFC 5545 3.1). name is upper-cased; text is the unfolded line verbatim. */
export type ContentLine = { name: string; params: Param[]; value: string; text: string; line: number };

/** A component with its properties and subcomponents. first/last index the logical line list (BEGIN/END lines). */
export type Component = { name: string; props: ContentLine[]; comps: Component[]; line: number; first: number; last: number };

export type Parsed = { lines: ContentLine[]; calendars: Component[] };

const NAME = /^[A-Za-z0-9-]+/;

/**
 * Split text into logical lines: CRLF, LF and lone CR all end a line, and a line break followed by
 * one space or tab is a fold (removed with that one whitespace character). Blank lines are dropped.
 * Returns each logical line with the physical line number it starts on.
 */
export function unfold(text: string): { lines: string[]; numbers: number[] } {
  const lines: string[] = [];
  const numbers: number[] = [];
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let physical = 1;
  let pieces: string[] = [];
  let startLine = 1;
  const breaks = /[\r\n]/g;
  while (i <= n) {
    breaks.lastIndex = i;
    const m = breaks.exec(text);
    const j = m ? m.index : n;
    pieces.push(text.slice(i, j));
    let k = j;
    if (k < n) {
      k += text.charCodeAt(k) === 13 && text.charCodeAt(k + 1) === 10 ? 2 : 1;
      physical++;
    }
    const next = k < n ? text.charCodeAt(k) : -1;
    if (j < n && (next === 32 || next === 9)) {
      i = k + 1;
      continue;
    }
    const line = pieces.length === 1 ? (pieces[0] as string) : pieces.join("");
    if (line.length) {
      lines.push(line);
      numbers.push(startLine);
    }
    pieces = [];
    startLine = physical;
    if (j >= n) break;
    i = k;
  }
  return { lines, numbers };
}

/** RFC 6868 parameter value decoding: ^n newline, ^' double quote, ^^ caret. */
function decodeCaret(value: string): string {
  if (!value.includes("^")) return value;
  return value.replace(/\^([n'^])/g, (_, c: string) => (c === "n" ? "\n" : c === "'" ? '"' : "^"));
}

/**
 * Parse one unfolded content line: name *(";" param) ":" value. Lenient: an unquoted TZID value may be
 * a URI ("scheme://...", as Outlook writes TZID=tzone://Microsoft/Utc); a date-time never starts with "//".
 */
export function parseLine(text: string, line: number): Outcome<ContentLine> {
  const m = NAME.exec(text);
  if (!m) return failure("IcsParseError", `line ${line}: expected a property name`, { line, text: text.slice(0, 80) });
  const name = m[0].toUpperCase();
  const params: Param[] = [];
  let i = m[0].length;
  while (text.charCodeAt(i) === 59 /* ; */) {
    i++;
    const pm = NAME.exec(text.slice(i, i + 128));
    if (!pm) return failure("IcsParseError", `line ${line}: expected a parameter name`, { line, text: text.slice(0, 80) });
    const pname = pm[0].toUpperCase();
    i += pm[0].length;
    const values: string[] = [];
    if (text.charCodeAt(i) === 61 /* = */) {
      i++;
      for (;;) {
        if (text.charCodeAt(i) === 34 /* " */) {
          const close = text.indexOf('"', i + 1);
          if (close < 0) return failure("IcsParseError", `line ${line}: unterminated quoted parameter value`, { line, text: text.slice(0, 80) });
          values.push(decodeCaret(text.slice(i + 1, close)));
          i = close + 1;
        } else {
          let j = i;
          while (j < text.length) {
            const c = text.charCodeAt(j);
            if (c === 44 || c === 59) break;
            if (c === 58 && !(pname === "TZID" && text.charCodeAt(j + 1) === 47 && text.charCodeAt(j + 2) === 47 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(text.slice(i, j)))) break;
            j++;
          }
          values.push(decodeCaret(text.slice(i, j)));
          i = j;
        }
        if (text.charCodeAt(i) !== 44 /* , */) break;
        i++;
      }
    }
    params.push({ name: pname, values });
  }
  if (text.charCodeAt(i) !== 58 /* : */) return failure("IcsParseError", `line ${line}: expected ':' after the property name and parameters`, { line, text: text.slice(0, 80) });
  return { ok: true, value: { name, params, value: text.slice(i + 1), text, line } };
}

/**
 * Parse iCalendar text into content lines and a component tree. Lenient about line endings, blank
 * lines, a byte-order mark, property-name case and a missing final END:VCALENDAR; strict about
 * malformed lines, unbalanced BEGIN/END and content outside VCALENDAR.
 */
export function parseContent(text: string): Outcome<Parsed> {
  const { lines: raw, numbers } = unfold(text);
  const lines: ContentLine[] = [];
  const calendars: Component[] = [];
  const stack: Component[] = [];
  for (let index = 0; index < raw.length; index++) {
    const parsed = parseLine(raw[index] as string, numbers[index] as number);
    if (!parsed.ok) return parsed;
    const cl = parsed.value;
    lines.push(cl);
    if (cl.name === "BEGIN") {
      const name = cl.value.trim().toUpperCase();
      if (!NAME.test(name)) return failure("IcsParseError", `line ${cl.line}: BEGIN without a component name`, { line: cl.line });
      if (stack.length === 0 && name !== "VCALENDAR") return failure("IcsParseError", `line ${cl.line}: ${name} outside VCALENDAR`, { line: cl.line });
      const comp: Component = { name, props: [], comps: [], line: cl.line, first: index, last: -1 };
      const parent = stack[stack.length - 1];
      if (parent) parent.comps.push(comp);
      else calendars.push(comp);
      stack.push(comp);
    } else if (cl.name === "END") {
      const name = cl.value.trim().toUpperCase();
      const top = stack.pop();
      if (!top) return failure("IcsParseError", `line ${cl.line}: END:${name} without a matching BEGIN`, { line: cl.line });
      if (top.name !== name) return failure("IcsParseError", `line ${cl.line}: END:${name} closes ${top.name} (opened on line ${top.line})`, { line: cl.line });
      top.last = index;
    } else {
      const top = stack[stack.length - 1];
      if (!top) return failure("IcsParseError", `line ${cl.line}: property ${cl.name} outside VCALENDAR`, { line: cl.line });
      top.props.push(cl);
    }
  }
  if (stack.length > 1 || (stack.length === 1 && (stack[0] as Component).name !== "VCALENDAR")) {
    const open = stack[stack.length - 1] as Component;
    return failure("IcsParseError", `${open.name} opened on line ${open.line} is not closed`, { line: open.line });
  }
  if (stack.length === 1) (stack[0] as Component).last = lines.length;
  if (calendars.length === 0) return failure("IcsParseError", "no VCALENDAR found");
  return { ok: true, value: { lines, calendars } };
}

/** Unescape a TEXT value (RFC 5545 3.3.11). Unknown escapes are kept as written. */
export function unescapeText(value: string): string {
  if (!value.includes("\\")) return value;
  return value.replace(/\\([\\;,nN])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

/** Split a multi-valued TEXT value on unescaped commas, then unescape each part. */
export function splitText(value: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 92) i++;
    else if (c === 44) {
      out.push(unescapeText(value.slice(start, i)));
      start = i + 1;
    }
  }
  out.push(unescapeText(value.slice(start)));
  return out;
}

/** Escape a TEXT value. CRLF and lone CR become \n. */
export function escapeText(value: string): string {
  return value.replace(/\r\n|[\\;,\n\r]/g, (c) => (c === "\\" ? "\\\\" : c === ";" ? "\\;" : c === "," ? "\\," : "\\n"));
}

/** Encode a parameter value: RFC 6868 for newline, double quote and caret; quoted when it holds , ; or :. */
export function encodeParamValue(value: string): string {
  const v = /[\^"\n\r]/.test(value) ? value.replace(/\r\n|[\^"\n\r]/g, (c) => (c === "^" ? "^^" : c === '"' ? "^'" : "^n")) : value;
  return /[,;:]/.test(v) ? `"${v}"` : v;
}

export function formatParam(p: Param): string {
  return p.values.length ? `${p.name}=${p.values.map(encodeParamValue).join(",")}` : p.name;
}

export function formatParams(params: readonly Param[]): string {
  return params.map(formatParam).join(";");
}

/** Parse a parameter string as stored in Attendee.x / xp ("A=1;B="x,y""). */
export function parseParamString(text: string): Param[] {
  if (!text) return [];
  const parsed = parseLine(`X;${text}:`, 0);
  return parsed.ok ? parsed.value.params : [];
}

/**
 * Fold a content line at 75 octets (RFC 5545 3.1). Continuation lines start with one space, which
 * counts toward their 75 octets. Lines are only split between code points, never inside a UTF-8
 * sequence. Returns the folded line without the final CRLF.
 */
export function foldLine(line: string): string {
  if (line.length <= 75 && !/[^\x00-\x7f]/.test(line)) return line;
  const out: string[] = [];
  let start = 0;
  let octets = 0;
  let limit = 75;
  for (let i = 0; i < line.length; ) {
    const c = line.charCodeAt(i);
    let units = 1;
    let size: number;
    if (c < 0x80) size = 1;
    else if (c < 0x800) size = 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < line.length && (line.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      size = 4;
      units = 2;
    } else size = 3;
    if (octets + size > limit) {
      out.push(line.slice(start, i));
      start = i;
      octets = 0;
      limit = 74;
    }
    octets += size;
    i += units;
  }
  out.push(line.slice(start));
  return out.join("\r\n ");
}

/**
 * Decode iCalendar bytes. Folds are removed at byte level before UTF-8 decoding, so a fold that
 * splits a multi-byte character (as Google and Outlook write them) decodes correctly. Returns the
 * logical lines joined with CRLF. Invalid UTF-8 is IcsParseError.
 */
export function decodeIcs(bytes: Uint8Array): Outcome<string> {
  const n = bytes.length;
  let i = n >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const lines: string[] = [];
  let physical = 1;
  let buf = new Uint8Array(256);
  let len = 0;
  let start = 1;
  const push = (b: number) => {
    if (len === buf.length) {
      const next = new Uint8Array(buf.length * 2);
      next.set(buf);
      buf = next;
    }
    buf[len++] = b;
  };
  while (i <= n) {
    const b = i < n ? (bytes[i] as number) : -1;
    if (b === 13 || b === 10 || b === -1) {
      let k = i;
      if (b !== -1) {
        k += b === 13 && bytes[i + 1] === 10 ? 2 : 1;
        physical++;
      }
      const next = k < n ? bytes[k] : -1;
      if (b !== -1 && (next === 32 || next === 9)) {
        i = k + 1;
        continue;
      }
      if (len) {
        const text = decodeUtf8(buf, len);
        if (text === undefined) return failure("IcsParseError", `line ${start}: invalid UTF-8`, { line: start });
        lines.push(text);
      }
      len = 0;
      start = physical;
      if (b === -1) break;
      i = k;
      continue;
    }
    push(b);
    i++;
  }
  return { ok: true, value: lines.length ? lines.join("\r\n") + "\r\n" : "" };
}

/** Strict UTF-8 decoding (no overlongs, no surrogates); undefined when invalid. */
export function decodeUtf8(bytes: Uint8Array, length = bytes.length): string | undefined {
  let out = "";
  let chunk: number[] = [];
  for (let i = 0; i < length; ) {
    const b = bytes[i] as number;
    let cp: number;
    if (b < 0x80) {
      cp = b;
      i++;
    } else {
      let need: number;
      let min: number;
      if (b >= 0xc2 && b <= 0xdf) {
        need = 1;
        cp = b & 0x1f;
        min = 0x80;
      } else if (b >= 0xe0 && b <= 0xef) {
        need = 2;
        cp = b & 0x0f;
        min = 0x800;
      } else if (b >= 0xf0 && b <= 0xf4) {
        need = 3;
        cp = b & 0x07;
        min = 0x10000;
      } else return undefined;
      if (i + need >= length) return undefined;
      for (let k = 1; k <= need; k++) {
        const c = bytes[i + k];
        if (c === undefined || (c & 0xc0) !== 0x80) return undefined;
        cp = (cp << 6) | (c & 0x3f);
      }
      if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
      i += need + 1;
    }
    if (cp > 0xffff) {
      cp -= 0x10000;
      chunk.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else chunk.push(cp);
    if (chunk.length >= 4096) {
      out += String.fromCharCode(...chunk);
      chunk = [];
    }
  }
  return out + String.fromCharCode(...chunk);
}

/** UTF-8 encoding of a string (lone surrogates become U+FFFD). */
export function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      c = 0x10000 + ((c - 0xd800) << 10) + (text.charCodeAt(++i) - 0xdc00);
    } else if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return Uint8Array.from(out);
}
