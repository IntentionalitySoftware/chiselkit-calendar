import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ExpansionError, expand, type Instance } from "../src/index.ts";
import { ruleVectors, setVectors, type RecurSeed } from "../scripts/lib/recur-corpus.ts";
import { strip, utcText, vectorEvent } from "./recur/vector-event.ts";

const read = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const records = (path: string) => read(path).trim().split("\n").map((l) => JSON.parse(l) as Expected);
type Expected = { id: string; instances: (string | null)[][]; complete: boolean; normalised: string[]; disagreement?: { note: string } };

const FROM = -2208988800; // 1900-01-01T00:00:00Z
/** The kit's iteration guard fired: the rule produced nothing in LIMITS.recurrenceSearchYears. */
const NO_MATCH = "InvalidRecurrence: noMatch";

/** Expand one vector with the kit, taking the same number of instances the oracle recorded. */
function kit(ev: ReturnType<typeof vectorEvent>, zone: string | undefined, expected: Expected, shape: (i: Instance, timed: boolean) => (string | null)[]): (string | null)[][] | string {
  const timed = ev.start.length > 8 && (ev.start.endsWith("Z") || ev.start.includes("@"));
  const r = expand({ v: ev }, { from: FROM, to: null }, zone ?? "Etc/UTC");
  if (!r.ok) return r.code + ": " + r.message;
  const out: (string | null)[][] = [];
  const limit = expected.complete ? expected.instances.length + 1 : expected.instances.length;
  try {
    for (const i of r.value) {
      out.push(shape(i, timed));
      if (out.length >= limit) break;
    }
  } catch (e) {
    if (e instanceof ExpansionError && e.failure.details?.reason === "noMatch") return NO_MATCH;
    return String(e);
  }
  return out;
}

const ruleShape = (i: Instance, timed: boolean) => [strip(i.start), timed ? utcText(i.from) : null];
const setShape = (i: Instance, timed: boolean) => [strip(i.recurrenceId), strip(i.start), timed ? utcText(i.from) : null, strip(i.end), timed ? utcText(i.to) : null];

/**
 * Zero unexplained diffs. The one explained class: a rule that never matches. dateutil iterates to year
 * 9999 and returns only DTSTART and the RDATEs; the kit stops with InvalidRecurrence (reason
 * "noMatch") after LIMITS.recurrenceSearchYears. Explained only when the oracle found no rule instance.
 */
function compare(name: string, pairs: [string, unknown, Expected, string[]?][]): number {
  const diffs: string[] = [];
  let guarded = 0;
  for (const [id, got, want, explicit] of pairs) {
    if (got === NO_MATCH && explicit && want.instances.every((i) => explicit.includes(i[0] as string))) {
      guarded++;
      continue;
    }
    if (JSON.stringify(got) !== JSON.stringify(want.instances)) diffs.push(id + "\n  kit    " + JSON.stringify(got).slice(0, 400) + "\n  oracle " + JSON.stringify(want.instances).slice(0, 400));
  }
  assert.deepEqual(diffs.slice(0, 5), [], name + ": " + diffs.length + " unexplained diffs");
  return guarded;
}

test("RFC 5545 §3.8.5.3: zero diffs against the locked oracle on all 43 vectors", () => {
  const rfc = JSON.parse(read("vectors/rfc5545-rrule.json")).vectors as { id: string; zone: string; dtstart: string; rrule: string; exdate?: string[] }[];
  const expected = new Map(records("expected/rfc5545-rrule.jsonl").map((r) => [r.id, r]));
  assert.equal(rfc.length, 43);
  compare("rfc", rfc.map((v) => {
    const want = expected.get(v.id) as Expected;
    return [v.id, kit(vectorEvent(v), v.zone, want, ruleShape), want];
  }));
});

test("DST transitions: zero diffs on the 2,066 zone-transition expansions (D1, D1a)", () => {
  const out = records("expected/zones-expand.jsonl");
  assert.equal(out.length, 2066);
  compare("zones-expand", out.map((want) => {
    // DTSTART is always the first instance, so the vector is recoverable from its id and first instance.
    const zone = want.id.slice(0, want.id.indexOf("@"));
    const dtstart = (want.instances[0] as string[])[0] as string;
    const rrule = want.id.endsWith("/daily") ? "FREQ=DAILY;COUNT=5" : "FREQ=WEEKLY;COUNT=3";
    return [want.id, kit(vectorEvent({ zone, dtstart, rrule }), zone, want, ruleShape), want];
  }));
});

const seed = JSON.parse(read("vectors/recur/seed.json")) as RecurSeed;

test("generated corpus: zero diffs on the seeded rules across zones and BY* combinations", (t) => {
  const vectors = ruleVectors(seed);
  const out = records("expected/recur-rules.jsonl");
  assert.ok(vectors.length >= 5000);
  assert.deepEqual(out.map((r) => r.id), vectors.map((v) => v.id));
  const guarded = compare("recur-rules", vectors.map((v, i) => [v.id, kit(vectorEvent(v), v.zone, out[i] as Expected, ruleShape), out[i] as Expected, [v.dtstart, ...(v.rdate ?? [])]]));
  assert.ok(guarded < vectors.length / 100, guarded + " never-matching rules");
  t.diagnostic(vectors.length + " rules, " + guarded + " explained by the no-match guard, " + out.filter((o) => o.disagreement).length + " with the R2 oracle disagreement");
});

test("generated corpus: zero diffs on the seeded sets (RDATE incl. PERIOD, EXDATE, overrides, THISANDFUTURE)", () => {
  const vectors = setVectors(seed);
  const out = records("expected/recur-sets.jsonl");
  assert.deepEqual(out.map((r) => r.id), vectors.map((v) => v.id));
  compare("recur-sets", vectors.map((v, i) => [v.id, kit(vectorEvent(v), v.zone, out[i] as Expected, setShape), out[i] as Expected]));
});
