import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeIcs, encodeUtf8, escapeText, foldLine, parseContent, unescapeText, unfold, utf8Length } from "../src/index.ts";
import { encodeParamValue, parseLine, splitText } from "../src/ics/content.ts";
import { rng, randomText } from "./ics-gen.ts";

const seed = JSON.parse(readFileSync(new URL("../vectors/ics-seed.json", import.meta.url), "utf8")) as { foldCases: number };

test("unfolding: CRLF, LF and lone CR; space and tab folds; blank lines dropped; physical line numbers", () => {
  const { lines, numbers } = unfold("BEGIN:VCALENDAR\r\nSUMMARY:a\r\n b\r\n\tc\n\nX:1\rY:2\r\n  two spaces\r\nEND:VCALENDAR");
  assert.deepEqual(lines, ["BEGIN:VCALENDAR", "SUMMARY:abc", "X:1", "Y:2 two spaces", "END:VCALENDAR"]);
  assert.deepEqual(numbers, [1, 2, 6, 7, 9]);
  assert.deepEqual(unfold("\ufeffA:1").lines, ["A:1"]);
});

test("decodeIcs removes folds at byte level, so a fold inside a multi-byte character decodes", () => {
  for (const ch of ["é", "日", "😀"]) {
    const bytes = encodeUtf8(`SUMMARY:x${ch}y`);
    for (let cut = 10; cut < bytes.length; cut++) {
      const folded = new Uint8Array([...bytes.slice(0, cut), 13, 10, 32, ...bytes.slice(cut)]);
      const lf = new Uint8Array([...bytes.slice(0, cut), 10, 9, ...bytes.slice(cut)]);
      for (const input of [folded, lf]) {
        const out = decodeIcs(input);
        assert.ok(out.ok);
        assert.equal(out.value, `SUMMARY:x${ch}y\r\n`);
      }
    }
  }
  const bad = decodeIcs(new Uint8Array([0x41, 0x3a, 0xc3, 0x28, 13, 10]));
  assert.equal(!bad.ok && bad.code, "IcsParseError");
  const bom = decodeIcs(new Uint8Array([0xef, 0xbb, 0xbf, 0x41, 0x3a, 0x31]));
  assert.ok(bom.ok && bom.value === "A:1\r\n");
});

test("content lines: quoted parameters with : ; , and multiple values, RFC 6868, lower-case names", () => {
  const p = parseLine(`attendee;cn="Doe, John; Jr.: Esq";member="mailto:a@example.com","mailto:b@example.com";X-Q=^'hi^' ^^ ^n:mailto:j@example.com`, 1);
  assert.ok(p.ok);
  assert.equal(p.value.name, "ATTENDEE");
  assert.deepEqual(p.value.params, [
    { name: "CN", values: ["Doe, John; Jr.: Esq"] },
    { name: "MEMBER", values: ["mailto:a@example.com", "mailto:b@example.com"] },
    { name: "X-Q", values: ['"hi" ^ \n'] },
  ]);
  assert.equal(p.value.value, "mailto:j@example.com");
  for (const bad of ["no colon here", ";X:1", 'A;B="open:1']) assert.equal(parseLine(bad, 3).ok, false);
});

test("an unquoted TZID may be a URI (tzone://Microsoft/Utc); other parameters end at the first colon", () => {
  const tz = parseLine("DTSTART;TZID=tzone://Microsoft/Utc:20270702T160000", 1);
  assert.ok(tz.ok);
  assert.deepEqual([tz.value.params[0]?.values, tz.value.value], [["tzone://Microsoft/Utc"], "20270702T160000"]);
  const url = parseLine("URL;X-A=Join://example.org/x", 1);
  assert.ok(url.ok);
  assert.deepEqual([url.value.params[0]?.values, url.value.value], [["Join"], "//example.org/x"]);
  const path = parseLine("URL;TZID=Asia/Tokyo://x", 1);
  assert.ok(path.ok);
  assert.equal(path.value.value, "//x");
});

test("component tree: unbalanced or misplaced components are typed parse errors; a missing final END:VCALENDAR is tolerated", () => {
  const ok = parseContent("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nEND:VEVENT\r\n");
  assert.ok(ok.ok && ok.value.calendars[0]?.comps[0]?.name === "VEVENT");
  for (const bad of [
    "BEGIN:VEVENT\r\nEND:VEVENT\r\n",
    "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
    "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\n",
    "UID:1\r\n",
    "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\nEND:VCALENDAR\r\n",
    "",
  ]) {
    const r = parseContent(bad);
    assert.equal(!r.ok && r.code, "IcsParseError", bad);
  }
});

test("TEXT escaping: \\\\ \\; \\, \\n \\N, unknown escapes kept, multi-value split on unescaped commas", () => {
  assert.equal(unescapeText("a\\\\b\\;c\\,d\\ne\\Nf\\:g\\"), "a\\b;c,d\ne\nf\\:g\\");
  assert.equal(escapeText("a\\b;c,d\ne\r\nf\rg"), "a\\\\b\\;c\\,d\\ne\\nf\\ng");
  assert.deepEqual(splitText("one,two\\,three,four\\\\,five"), ["one", "two,three", "four\\", "five"]);
});

test("property: fold/unfold and escape/unescape round-trip; folded lines are at most 75 octets", () => {
  const r = rng("fold");
  for (let i = 0; i < seed.foldCases; i++) {
    const text = randomText(r, 0, 400);
    const line = `DESCRIPTION;X-P=${encodeParamValue(randomText(r, 0, 30))}:${escapeText(text)}`;
    const folded = foldLine(line);
    for (const physical of folded.split("\r\n")) assert.ok(utf8Length(physical) <= 75, physical);
    assert.ok(!/\r\n(?! )/.test(folded));
    const back = unfold(folded + "\r\n").lines;
    assert.deepEqual(back, [line]);
    const parsed = parseLine(back[0] as string, 1);
    assert.ok(parsed.ok);
    assert.equal(unescapeText(parsed.value.value), text.replace(/\r\n|\r/g, "\n"));
    const bytes = encodeUtf8(folded + "\r\n");
    const decoded = decodeIcs(bytes);
    assert.ok(decoded.ok && decoded.value === line + "\r\n");
  }
});

test("property: parameter values with any printable text round-trip through encoding", () => {
  const r = rng("params");
  for (let i = 0; i < seed.foldCases; i++) {
    const values = Array.from({ length: 1 + Math.floor(r() * 3) }, () => randomText(r, 0, 40).replace(/\r\n|\r/g, "\n"));
    const line = `X-A;X-P=${values.map(encodeParamValue).join(",")}:v`;
    const p = parseLine(line, 1);
    assert.ok(p.ok, line);
    assert.deepEqual(p.value.params[0]?.values, values);
  }
});

test("byte-level folds at every offset of a long multi-byte line decode to the original", () => {
  const r = rng("bytes");
  for (let i = 0; i < 200; i++) {
    const line = `SUMMARY:${escapeText(randomText(r, 20, 120))}`;
    const bytes = encodeUtf8(line);
    const cut = 9 + Math.floor(r() * (bytes.length - 9));
    const folded = new Uint8Array([...bytes.slice(0, cut), 13, 10, 32, ...bytes.slice(cut), 13, 10]);
    const out = decodeIcs(folded);
    assert.ok(out.ok);
    assert.equal(out.value, line + "\r\n");
  }
});
