#!/usr/bin/env node
// chiselkit-calendar-mcp: a local MCP server over stdio. Calendars are Brain artifacts in a local SQLite
// directory (Brain's Node adapter), so every write is journaled with receipts, history and undo. The server
// is the host: it reads the wall clock (or a fixed one) and its time zone option and passes both to Brain as
// inputs; the kit itself never reads a clock or host zone data. stdout carries only MCP messages.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { CallerContext } from "@chiselkit/brain";
import { BRAIN_COMMIT, ENGINE, PACKAGE_VERSION } from "../src/engine.ts";
import { canonicalZoneName } from "../src/tz/table.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = `Usage: chiselkit-calendar-mcp [--data DIR] [--time-zone ZONE] [--clock MS] [--seed TEXT]

  --data DIR        calendar storage (env CHISELKIT_CALENDAR_DATA; default ${defaultData()})
  --time-zone ZONE  the host time zone Brain records with each write (env CHISELKIT_CALENDAR_TIME_ZONE; default UTC)
  --clock MS        a fixed Brain clock in epoch milliseconds, for reproducible runs (env CHISELKIT_CALENDAR_CLOCK_MS; default the wall clock)
  --seed TEXT       a fixed Brain seed, for reproducible runs (env CHISELKIT_CALENDAR_SEED; default random per write)

Needs a chiselkit-brain checkout at ${BRAIN_COMMIT}: CHISELKIT_BRAIN_DIR, else node_modules/@chiselkit/brain.
`;

function defaultData(): string {
  if (process.env.XDG_DATA_HOME) return join(process.env.XDG_DATA_HOME, "chiselkit-calendar");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "chiselkit-calendar");
  return join(homedir(), ".local", "share", "chiselkit-calendar");
}

function stop(message: string): never {
  process.stderr.write(`chiselkit-calendar-mcp: ${message}\n`);
  process.exit(1);
}

export type Options = { data: string; timeZone: string; clockMs: number | undefined; seed: string | undefined };

function options(argv: string[]): Options {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: { data: { type: "string" }, "time-zone": { type: "string" }, clock: { type: "string" }, seed: { type: "string" }, help: { type: "boolean" } }, strict: true, allowPositionals: false });
  } catch (e) {
    stop(`${(e as Error).message}\n\n${USAGE}`);
  }
  const v = parsed.values;
  if (v.help) {
    process.stderr.write(USAGE);
    process.exit(0);
  }
  const env = process.env;
  const zone = v["time-zone"] ?? env.CHISELKIT_CALENDAR_TIME_ZONE ?? "UTC";
  const timeZone = canonicalZoneName(zone);
  if (timeZone === undefined) stop(`unknown time zone ${zone}; pass an IANA name such as America/Chicago`);
  const clock = v.clock ?? env.CHISELKIT_CALENDAR_CLOCK_MS;
  const clockMs = clock === undefined ? undefined : Number(clock);
  if (clockMs !== undefined && !(Number.isSafeInteger(clockMs) && clockMs >= 0)) stop(`--clock must be epoch milliseconds, not ${clock}`);
  return { data: resolve(v.data ?? env.CHISELKIT_CALENDAR_DATA ?? defaultData()), timeZone, clockMs, seed: v.seed ?? env.CHISELKIT_CALENDAR_SEED };
}

/** The pinned Brain checkout, or a clear startup failure: Brain is not on npm, so it comes from a local checkout. */
function brainCheckout(): string {
  const env = process.env.CHISELKIT_BRAIN_DIR;
  const link = join(ROOT, "node_modules", "@chiselkit", "brain");
  const dir = env !== undefined ? resolve(env) : link;
  const how = `Clone https://github.com/IntentionalitySoftware/chiselkit-brain, check out ${BRAIN_COMMIT}, and set CHISELKIT_BRAIN_DIR to it.`;
  if (!existsSync(join(dir, "package.json")) || !existsSync(join(dir, "src", "node.ts"))) stop(`no chiselkit-brain checkout at ${dir}. ${how}`);
  let head: string;
  try {
    head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    stop(`cannot read the git commit of the chiselkit-brain checkout at ${dir}. ${how}`);
  }
  if (head !== BRAIN_COMMIT) stop(`the chiselkit-brain checkout at ${dir} is at ${head}; this release needs ${BRAIN_COMMIT}. ${how}`);
  const real = realpathSync(dir);
  let linked: string | undefined;
  try {
    linked = realpathSync(link);
  } catch {
    linked = undefined;
  }
  if (linked !== real) stop(`node_modules/@chiselkit/brain does not point at ${real}; run CHISELKIT_BRAIN_DIR=${real} npm run brain:pin in ${ROOT} to link it.`);
  return real;
}

const opts = options(process.argv.slice(2));
brainCheckout();
const [{ openNodeBrain }, { calendarBackend }, { McpServer }, { StdioServerTransport }, { register }, { TOOLS }] = await Promise.all([
  import("@chiselkit/brain/node"),
  import("../src/brain.ts"),
  import("@modelcontextprotocol/server"),
  import("@modelcontextprotocol/server/stdio"),
  import("./registry.ts"),
  import("./tools/index.ts"),
]);

const now = opts.clockMs === undefined ? () => Date.now() : () => opts.clockMs as number;
const seed = opts.seed === undefined ? () => randomBytes(16).toString("hex") : () => opts.seed as string;
let brain: ReturnType<typeof openNodeBrain>;
try {
  brain = openNodeBrain({ backend: calendarBackend, directory: opts.data, timeZone: opts.timeZone, now, seed });
} catch (e) {
  stop(`cannot open ${opts.data}: ${(e as Error).message}. Only one server may use a data directory at a time.`);
}

/** Every call gets a fresh context; the local user owns every calendar in the data directory. */
const context = (artifact: string): CallerContext => ({
  version: 1,
  issuedAt: now(),
  organization: "local",
  canvas: "local",
  artifact,
  actor: { kind: "agent", id: "mcp", label: "MCP client" },
  role: "manager",
});

const server = new McpServer(
  { name: "chiselkit-calendar", version: PACKAGE_VERSION },
  {
    capabilities: { tools: {} },
    instructions: `ChiselKit Calendar (${ENGINE.version}). Each calendar is a durable local artifact named by the id you give create_calendar; pass it as calendar to every tool. Writes take a requestId (a new positive integer per distinct write; retries reuse it) and an optional baseTx. Times are CalTime text: YYYYMMDD, YYYYMMDDTHHMMSSZ, or YYYYMMDDTHHMMSS@Zone. Every result is { ok: true, value } or a tool error { ok: false, code, message, details }.`,
  },
);
register(server, { brain, context }, TOOLS);

let closing: Promise<void> | undefined;
const shutdown = () =>
  (closing ??= (async () => {
    await server.close().catch(() => {});
    await brain.close();
    process.exit(0);
  })());
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
const transport = new StdioServerTransport();
transport.onclose = () => void shutdown();
await server.connect(transport);
process.stderr.write(`chiselkit-calendar-mcp ${PACKAGE_VERSION}: serving ${opts.data} over stdio\n`);
