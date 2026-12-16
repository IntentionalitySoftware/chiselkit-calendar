import { TZDB_VERSION } from "./tz/tzdb.generated.ts";

export const STATE_VERSION = 1 as const;
export const PACKAGE_VERSION = "0.0.0";

/**
 * Engine identity recorded by Brain on every revision. The tzdb release is part of it:
 * changing tzdb can move instances, so it is an engine release with an explicit migration.
 */
export const ENGINE = {
  package: PACKAGE_VERSION,
  state: STATE_VERSION,
  tzdb: TZDB_VERSION,
  version: `chiselkit-calendar/${PACKAGE_VERSION} state/${STATE_VERSION} tzdb/${TZDB_VERSION}`,
} as const;
