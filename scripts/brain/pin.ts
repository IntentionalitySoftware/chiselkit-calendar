// Locates the pinned Brain checkout for the Brain proofs: CHISELKIT_BRAIN_DIR, else ../.pins/chiselkit-brain-34a48eb
// next to this repository. Checks its commit and cleanliness and points node_modules/@chiselkit/brain at it.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { at, fail } from "../lib/common.ts";

import { BRAIN_COMMIT } from "../../src/engine.ts";

/** The pinned Brain commit, defined once in src/engine.ts (it is part of the engine release id). */
export const BRAIN_SHA = BRAIN_COMMIT;
export const BRAIN_ENV = "CHISELKIT_BRAIN_DIR";

export function brainDir(): string {
  return resolve(process.env[BRAIN_ENV] ?? at("..", ".pins", "chiselkit-brain-34a48eb"));
}

/** Verify the checkout and make node_modules/@chiselkit/brain resolve to it. Returns its real path. */
export function linkBrain(): string {
  const dir = brainDir();
  if (!existsSync(resolve(dir, "package.json"))) fail(`no Brain checkout at ${dir}; set ${BRAIN_ENV} to a checkout of chiselkit-brain at ${BRAIN_SHA}`);
  const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (head !== BRAIN_SHA) fail(`${dir} is at ${head}, expected ${BRAIN_SHA}`);
  const dirty = execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim();
  if (dirty) fail(`${dir} has local changes:\n${dirty}`);
  const real = realpathSync(dir);
  const link = at("node_modules", "@chiselkit", "brain");
  let current: string | undefined;
  try {
    current = lstatSync(link).isSymbolicLink() ? realpathSync(resolve(dirname(link), readlinkSync(link))) : realpathSync(link);
  } catch {
    current = undefined;
  }
  if (current !== real) {
    rmSync(link, { recursive: true, force: true });
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(real, link, "dir");
    console.log(`brain: linked node_modules/@chiselkit/brain -> ${real}`);
  }
  return real;
}
