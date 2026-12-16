// Shared by test/ics-corpus.test.ts and scripts/ics-oracle.ts: import each corpus file into an empty
// calendar and export it with a fixed clock.
import { readFileSync } from "node:fs";
import { decodeIcs, emptyState, exportIcs, importIcs, type ImportReport, type State } from "../../src/index.ts";
import { at, readJson } from "./common.ts";

export const CORPUS_CLOCK = Date.UTC(2026, 11, 16, 12, 0, 0);
export const CORPUS_ZONE = "America/Chicago";

export function corpusFiles(): string[] {
  return readJson<{ files: { file: string }[] }>(at("vectors", "ics", "manifest.json")).files.map((f) => f.file);
}

export function fresh(): State {
  const s = emptyState(CORPUS_ZONE);
  s.cals.corpus = { name: "Corpus" };
  return s;
}

export function roundTrip(file: string): { state: State; report: ImportReport; exported: string } {
  const text = decodeIcs(readFileSync(at("vectors", "ics", file)));
  if (!text.ok) throw new Error(`${file}: ${text.message}`);
  const imported = importIcs(fresh(), { cal: "corpus", ics: text.value }, { clockMs: CORPUS_CLOCK });
  if (!imported.ok) throw new Error(`${file}: ${imported.code} ${imported.message}`);
  const exported = exportIcs(imported.value.state, { cal: "corpus", clockMs: CORPUS_CLOCK });
  if (!exported.ok) throw new Error(`${file}: ${exported.code} ${exported.message}`);
  return { state: imported.value.state, report: imported.value.report, exported: exported.value.ics };
}
