// Runs the standalone consumer on the script read from stdin and prints the result as JSON. The modules
// listed in absent must not be resolvable from this folder: the kit runs with zod alone.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { run } from "./standalone.mjs";

const absent = ["@chiselkit/brain", "@chiselkit/brain/node", "workerd", "esbuild", "miniflare", "wrangler", "@cloudflare/workers-types", "@types/node", "typescript"];
for (const name of absent) {
  try {
    import.meta.resolve(name);
    throw new Error(`Unexpected dependency: ${name}`);
  } catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  }
}
const script = JSON.parse(readFileSync(0, "utf8"));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
process.stdout.write(JSON.stringify({ absent, ...run(script, sha256) }));
