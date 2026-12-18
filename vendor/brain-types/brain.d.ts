// Type-checking shim for "@chiselkit/brain" in CI, which cannot clone the private Brain repository.
// It re-exports the vendored, hash-pinned type surface and declares the two runtime values the binding
// (src/brain.ts) uses, with their signatures at baf87dc (src/runtime.ts, src/common.ts). npm run brain:pin
// checks these declarations against the pin; npm run verify:brain type-checks against the real package.
import type { BackendAdapter, Json, Kit } from "./types.ts";
export type * from "./types.ts";
export type * from "./ports.ts";
export declare function jsonBackend<S, E extends Json, C extends Json[], P extends Json, I extends Json[] | null>(
  kit: Kit<S, E, C, P, I>,
): BackendAdapter;
export declare function canonical(value: unknown): string;
