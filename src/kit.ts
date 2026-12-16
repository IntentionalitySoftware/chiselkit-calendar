import { ENGINE, STATE_VERSION } from "./engine.ts";
import { failure, type Outcome } from "./errors.ts";
import { Edit as EditSchema, State as StateSchema, type Change, type Edit, type State } from "./schema.ts";

/** Host-supplied inputs (structurally identical to Brain's Inputs). */
export type Inputs = { clockMs: number; seed: string; timeZone: string };
export type ApplyOptions = { diffLimit?: number };
export type Applied = {
  state: State;
  changes: Change[];
  previous: Edit[] | null;
  counts?: Record<string, number>;
  truncated?: true;
};

export function emptyState(zone: string): State {
  return { v: STATE_VERSION, zone, cals: {}, events: {}, res: {}, avail: {} };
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

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The calendar kit. Structurally implements Brain's Kit<State, Edit, Change[], State, Edit[] | null>
 * without importing Brain. P0 fixes the contract only: apply validates edits and refuses with
 * Unsupported; behaviour arrives in M1-M5.
 */
export const calendarKit = {
  version: ENGINE.version,
  checkpoint(state: State): State {
    return clone(state);
  },
  restore(checkpoint: State): State {
    return clone(checkpoint);
  },
  apply(state: State, edits: Edit[], _inputs: Inputs, _options?: ApplyOptions): Outcome<Applied> {
    void state;
    const parsed = parseEdits(edits);
    if (!parsed.ok) return parsed;
    const first = parsed.value[0];
    return failure("Unsupported", "Calendar edits are not implemented yet", first ? { op: first.op } : {});
  },
};
