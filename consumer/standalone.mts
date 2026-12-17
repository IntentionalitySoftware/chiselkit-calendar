// The standalone consumer: only @chiselkit/calendar (packed tarball) and zod are installed. No Brain, no
// workerd, no Node types. It runs the shared consumer script directly on the kit and reports what a
// Brain-hosted run must reproduce. Digests are SHA-256 of canonical({ state, timeZone }), which is how
// Brain computes a revision digest, so they compare with the hosted heads directly.
import { ENGINE, calendarKit, canonicalJson, emptyState, readCalendar, type Edit, type Inputs, type State } from "@chiselkit/calendar";

export type Script = {
  zone: string;
  inputs: Inputs;
  steps: { name: string; edits: Edit[] }[];
  reads: ({ read: string } & Record<string, unknown>)[];
  roundTrip: { cal: string };
};

export function run(script: Script, sha256: (text: string) => string) {
  const digest = (state: State) => sha256(canonicalJson({ state, timeZone: script.inputs.timeZone }));
  let state = emptyState(script.zone);
  const created = { digest: digest(state) };
  const steps = script.steps.map((step) => {
    const r = calendarKit.apply(state, step.edits, script.inputs);
    if (!r.ok) return { name: step.name, ok: false as const, code: r.code, details: r.details ?? null };
    state = r.value.state;
    return { name: step.name, ok: true as const, changes: r.value.changes, previous: r.value.previous, counts: r.value.counts ?? null, digest: digest(state) };
  });
  const reads = script.reads.map((q) => {
    const r = readCalendar(state, q, { clockMs: script.inputs.clockMs });
    return r.ok ? { read: q.read, ok: true as const, value: r.value } : { read: q.read, ok: false as const, code: r.code };
  });
  const cal = script.roundTrip.cal;
  const first = readCalendar(state, { read: "exportIcs", cal }, { clockMs: script.inputs.clockMs });
  if (!first.ok) throw new Error(first.code);
  const ics = (first.value as { ics: string }).ics;
  const calendar = state.cals[cal];
  if (!calendar) throw new Error("no calendar " + cal);
  const imported = calendarKit.apply(emptyState(script.zone), [{ op: "addCalendar", id: cal, calendar }, { op: "importIcs", cal, ics }], script.inputs);
  if (!imported.ok) throw new Error(imported.code);
  const second = readCalendar(imported.value.state, { read: "exportIcs", cal }, { clockMs: script.inputs.clockMs });
  if (!second.ok) throw new Error(second.code);
  const again = (second.value as { ics: string }).ics;
  return {
    engine: ENGINE.version,
    created,
    steps,
    final: { digest: digest(state), events: Object.keys(state.events).length },
    reads,
    roundTrip: { cal, bytes: ics.length, sha256: sha256(ics), importedDigest: digest(imported.value.state), secondSha256: sha256(again), fixedPoint: again === ics },
  };
}
