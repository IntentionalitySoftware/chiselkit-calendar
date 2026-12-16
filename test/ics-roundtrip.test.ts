import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { State as StateSchema, canonicalJson, exportIcs, importIcs, utf8Length, type State } from "../src/index.ts";
import { randomState, rng } from "./ics-gen.ts";

const seed = JSON.parse(readFileSync(new URL("../vectors/ics-seed.json", import.meta.url), "utf8")) as { statesForFixedPoint: number; eventsPerState: number };
const CLOCK = Date.UTC(2026, 11, 16, 12, 0, 0);

function shell(s: State): State {
  const cals = Object.fromEntries(Object.entries(s.cals).map(([id, c]) => [id, { name: c.name, ...(c.owner ? { owner: c.owner } : {}) }]));
  return { ...s, cals, events: {}, avail: {} };
}

function roundTrip(s: State) {
  const first = exportIcs(s, { cal: "work", clockMs: CLOCK, maxBytes: Infinity });
  assert.ok(first.ok);
  const imported = importIcs(shell(s), { cal: "work", ics: first.value.ics, mode: "replace" }, { clockMs: CLOCK });
  if (!imported.ok) assert.fail(`${imported.code}: ${imported.message}\n${JSON.stringify(imported.details)}`);
  const second = exportIcs(imported.value.state, { cal: "work", clockMs: CLOCK, maxBytes: Infinity });
  assert.ok(second.ok);
  return { first: first.value, imported: imported.value, second: second.value };
}

test("property: export -> import -> export is a byte-exact fixed point, and import restores the state", () => {
  const r = rng("fixed-point");
  let events = 0;
  let bytes = 0;
  for (let i = 0; i < seed.statesForFixedPoint; i++) {
    const s = randomState(r, seed.eventsPerState);
    assert.ok(StateSchema.safeParse(s).success, `generated state ${i} is invalid`);
    const { first, imported, second } = roundTrip(s);
    const got = canonicalJson(imported.state);
    const want = canonicalJson(s);
    if (got !== want) {
      let k = 0;
      while (got[k] === want[k]) k++;
      assert.fail(`state ${i}: import(export(s)) != s near\n got: ${got.slice(Math.max(0, k - 200), k + 100)}\nwant: ${want.slice(Math.max(0, k - 200), k + 100)}`);
    }
    assert.equal(second.ics, first.ics, `state ${i}: second export differs`);
    assert.deepEqual(imported.report.dropped, []);
    events += first.events;
    bytes += first.bytes;
  }
  assert.ok(events >= seed.statesForFixedPoint * seed.eventsPerState);
  assert.ok(bytes > 0);
});

test("export is deterministic: independent of insertion order, DTSTAMP from the clock, lines at most 75 octets", () => {
  const s = randomState(rng("determinism"), 30);
  const shuffled: State = { ...s, events: Object.fromEntries(Object.entries(s.events).reverse()), avail: Object.fromEntries(Object.entries(s.avail).reverse()) };
  const a = exportIcs(s, { cal: "work", clockMs: CLOCK });
  const b = exportIcs(shuffled, { cal: "work", clockMs: CLOCK });
  assert.ok(a.ok && b.ok);
  assert.equal(a.value.ics, b.value.ics);
  for (const line of a.value.ics.split("\r\n")) assert.ok(utf8Length(line) <= 75);
  assert.ok(a.value.ics.endsWith("END:VCALENDAR\r\n"));
  const stamps = new Set([...a.value.ics.matchAll(/^DTSTAMP:(.*)$/gm)].map((m) => m[1]));
  assert.deepEqual([...stamps], ["20261216T120000Z"]);
  const later = exportIcs(s, { cal: "work", clockMs: CLOCK + 3_600_000 });
  assert.ok(later.ok && later.value.ics.includes("DTSTAMP:20261216T130000Z"));
});

test("every zone used has a VTIMEZONE, and no other", () => {
  const s = randomState(rng("zones"), 40);
  const out = exportIcs(s, { cal: "work", clockMs: CLOCK, maxBytes: Infinity });
  assert.ok(out.ok);
  const defined = new Set([...out.value.ics.matchAll(/^TZID:([^\r\n]*)$/gm)].map((m) => m[1]));
  const used = new Set([...out.value.ics.replace(/\r\n /g, "").matchAll(/;TZID=([^;:]+)/g)].map((m) => m[1]));
  assert.deepEqual([...defined].sort(), [...used].sort());
});

test("pagination: pages fit the byte budget, cover every event once, and each page imports", () => {
  const s = randomState(rng("pages"), 120);
  const seen: string[] = [];
  let after: string | undefined;
  let pages = 0;
  for (;;) {
    const page = exportIcs(s, { cal: "work", clockMs: CLOCK, maxBytes: 40_000, ...(after !== undefined ? { after } : {}) });
    assert.ok(page.ok);
    pages++;
    assert.ok(page.value.bytes <= 40_000 || page.value.events === 1, `page ${pages} is ${page.value.bytes} bytes`);
    const uids = [...page.value.ics.replace(/\r\n /g, "").matchAll(/^BEGIN:VEVENT\r\nUID:([^\r\n]*)$/gm)].map((m) => m[1] as string);
    seen.push(...new Set(uids));
    const back = importIcs(shell(s), { cal: "work", ics: page.value.ics }, { clockMs: CLOCK });
    assert.ok(back.ok, back.ok ? "" : back.message);
    if (page.value.next === null) break;
    after = page.value.next;
  }
  assert.ok(pages > 3);
  assert.deepEqual(seen, Object.keys(s.events).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
});
