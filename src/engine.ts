import { failure, type Failure } from "./errors.ts";
import { TZDB_VERSION } from "./tz/tzdb.generated.ts";

export const STATE_VERSION = 1 as const;
export const PACKAGE_VERSION = "1.0.0";
/** The chiselkit-brain commit this release is built and proven against (the hosted Worker, src/brain.ts and the proofs). */
export const BRAIN_COMMIT = "34a48eb6b90f213652fee09a2d1a156a5964a22b";

/**
 * Engine release id, recorded by Brain on every revision (Revision.engine) and published in the generated
 * contract. It names the package release, the state format, the tzdb release and the Brain pin. The tzdb
 * release is also stamped into every state (State.tzdb): changing tzdb can move instances, so a state
 * written under another tzdb is refused with EngineMismatch until an explicit migrate edit (engineCheck).
 */
export const ENGINE = {
  package: PACKAGE_VERSION,
  state: STATE_VERSION,
  tzdb: TZDB_VERSION,
  brain: BRAIN_COMMIT,
  version: `chiselkit-calendar/${PACKAGE_VERSION} state/${STATE_VERSION} tzdb/${TZDB_VERSION} brain/${BRAIN_COMMIT.slice(0, 7)}`,
} as const;

/** tzdb release names ("2026f", "2027a") order as text: the year, then the letter. */
export const compareTzdb = (a: string, b: string): number => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);

/**
 * Whether this engine may evaluate a state. A state stamped with an older tzdb is refused with
 * EngineMismatch until it is migrated: details.migrate is the edit that does it. A state without a tzdb
 * stamp predates v1 and cannot be migrated (reason "state"). A state from a newer tzdb or state format
 * cannot be read by this engine at all (roll forward). Brain's journal replay does not call this, so a
 * journal written by an older release still replays; only live edits and domain reads are gated.
 */
export function engineCheck(state: { v?: unknown; tzdb?: unknown }): Failure | undefined {
  const current = { state: STATE_VERSION, tzdb: TZDB_VERSION, engine: ENGINE.version };
  if (state.v !== STATE_VERSION) {
    const newer = typeof state.v === "number" && state.v > STATE_VERSION;
    return failure("EngineMismatch", `the calendar uses state format ${String(state.v)}; this engine reads format ${STATE_VERSION}`, { reason: newer ? "newer" : "state", stored: { state: state.v ?? null }, current, migrate: null });
  }
  if (state.tzdb === TZDB_VERSION) return undefined;
  if (typeof state.tzdb !== "string")
    return failure("EngineMismatch", `the calendar has no tzdb stamp, so it was written before ${ENGINE.version.split(" ")[0]}; create it again from its exported .ics`, { reason: "state", stored: { tzdb: null }, current, migrate: null });
  const stored = state.tzdb;
  if (compareTzdb(stored, TZDB_VERSION) > 0)
    return failure("EngineMismatch", `the calendar was written with tzdb ${stored}, newer than this engine's ${TZDB_VERSION}; use a release with tzdb ${stored} or later`, { reason: "newer", stored: { tzdb: stored }, current, migrate: null });
  return failure("EngineMismatch", `the calendar was written with tzdb ${stored}; this engine uses ${TZDB_VERSION}, which may place its instances differently. Apply the migrate edit to move it to ${TZDB_VERSION}`, { reason: "older", stored: { tzdb: stored }, current, migrate: { op: "migrate", tzdb: TZDB_VERSION } });
}
