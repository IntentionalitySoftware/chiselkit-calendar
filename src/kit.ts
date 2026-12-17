import { applyEdits } from "./edits.ts";
import { ENGINE, STATE_VERSION, engineCheck } from "./engine.ts";
import { TZDB_VERSION } from "./tz/tzdb.generated.ts";
import { describe, trace, verifyIntegrity } from "./inspect.ts";
import { failure, type Failure, type Outcome } from "./errors.ts";
import { Edit as EditSchema, State as StateSchema, type Change, type Edit, type State } from "./schema.ts";

/** Host-supplied inputs (structurally identical to Brain's Inputs). */
export type Inputs = { clockMs: number; seed: string; timeZone: string };
export type ApplyOptions = { diffLimit?: number };
/** JSON value (structurally Brain's Json). */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Applied = {
  state: State;
  changes: Change[];
  previous: Edit[] | null;
  counts?: Record<string, number>;
  truncated?: true;
};

export function emptyState(zone: string): State {
  return { v: STATE_VERSION, tzdb: TZDB_VERSION, zone, cals: {}, events: {}, res: {}, avail: {} };
}

/** Validate untrusted checkpoint JSON at the host boundary (create, import, restore from storage). */
export function parseState(value: unknown): Outcome<State> {
  const parsed = StateSchema.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : failure("InvalidState", "State does not match the calendar schema", { issues: issues(parsed.error) });
}

export function parseEdits(value: unknown): Outcome<Edit[]> {
  if (!Array.isArray(value)) return failure("InvalidEdit", "Edits must be an array");
  const out: Edit[] = [];
  for (const [index, edit] of value.entries()) {
    const parsed = EditSchema.safeParse(edit);
    if (!parsed.success) return failure("InvalidEdit", "Edit does not match the calendar edit schema", { index, issues: issues(parsed.error) });
    out.push(parsed.data);
  }
  return { ok: true, value: out };
}

function issues(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }) {
  return error.issues.slice(0, 8).map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
}

/**
 * EngineMismatch unless this engine may evaluate the state (engineCheck). A state stamped with an older
 * tzdb accepts only a batch whose first edit moves it to this engine's tzdb: migrate, or a restore of the
 * current tzdb (the undo of the migrate's own inverse, and Brain's revertTo across a migrate).
 */
export function engineGate(state: State, edits?: readonly Edit[]): Failure | undefined {
  const f = engineCheck(state);
  if (f === undefined) return undefined;
  const first = edits?.[0];
  const moves = first !== undefined && (first.op === "migrate" || (first.op === "restore" && first.tzdb === TZDB_VERSION));
  return moves && f.details?.reason === "older" ? undefined : f;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The calendar kit. Structurally implements Brain's Kit<State, Edit, Change[], State, Edit[] | null>
 * without importing Brain. apply is all-or-nothing: a refusal returns a typed failure and the input
 * state is never modified. describe, trace and verifyIntegrity are the optional Kit hooks that Brain's
 * jsonBackend forwards.
 */
export const calendarKit = {
  version: ENGINE.version,
  checkpoint(state: State): State {
    return clone(state);
  },
  restore(checkpoint: State): State {
    return clone(checkpoint);
  },
  apply(state: State, edits: Edit[], inputs: Inputs, options?: ApplyOptions): Outcome<Applied> {
    const parsed = parseEdits(edits);
    if (!parsed.ok) return parsed;
    const stale = engineGate(state, parsed.value);
    if (stale) return stale;
    const r = applyEdits(state, parsed.value, inputs, options?.diffLimit);
    if (!r.ok) return r;
    const { state: next, changes, previous, counts, truncated } = r.value;
    return { ok: true, value: { state: next, changes, previous, counts, ...(truncated ? { truncated } : {}) } };
  },
  describe(state: State, budget: number): Outcome<Json> {
    return engineGate(state) ?? describe(state, budget);
  },
  trace(state: State, query: Json): Outcome<Json> {
    return engineGate(state) ?? trace(state, query);
  },
  verifyIntegrity(state: State): Json | Outcome<Json> {
    return engineGate(state) ?? verifyIntegrity(state);
  },
};
