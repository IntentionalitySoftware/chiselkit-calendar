// The throwaway host Worker of the Cloudflare staging proof (chiselkit-staging-calendar-host). It binds the
// staging calendar Worker as CALENDAR (entrypoint Calendars) and CALENDAR_DEFAULT (its default entrypoint), and
// has no routes, workers.dev or preview URLs: its own fetch answers 404. The work runs on a cron trigger, at the
// minutes PLAN names (parity, then the measurement setup, then the cold-open ticks), and every result is logged
// as STAGING lines that scripts/brain/staging.ts collects with wrangler tail. Build: node scripts/brain/staging.ts build.
import { emptyState } from "../../src/index.ts";
import { consumerRun, contexts, coldApply, coldRead, destroyAll, rpcChecks, setupMeasured, slots, type Call } from "./staging-lib.ts";

type Stub = { fetch(request: Request): Promise<Response> } & Record<string, (...args: unknown[]) => Promise<unknown>>;
type Env = { CALENDAR: Stub; CALENDAR_DEFAULT: { fetch(request: Request): Promise<Response> }; PLAN: string };
/** Minute offsets from the anchor (the minute of the first tick that ran), so a late cron start shifts nothing. */
type Plan = { run: string; parityAt: number; setupAt: number; measureAt: number; ticks: number };
/** Inlined at build time (esbuild define): checkpoint JSON of the M4 typical and near-limit states and the M5 team, and the M5 queries. */
declare const STAGING_DATA: { typical: string; atLimit: string; team: string; teamQueries: Record<string, Record<string, unknown>> };

export const POOL = 6;
/** Parity runs on each of the first PARITY_TICKS minutes (independent artifacts per minute), so a late first cron tick still yields one. */
export const PARITY_TICKS = 3;
const HTTP_METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"];
const PATHS = ["/", "/calendars", "/admin", "/cdn-cgi/trace", "/__scheduled"];
const NOT_EXPOSED = ["call", "query", "injectFault", "markTombstone", "tombstonePin", "submitJob", "trace", "alarm", "run", "brainCall", "readCall"];

async function probes(env: Env) {
  const statuses: Record<string, number> = {};
  for (const method of HTTP_METHODS)
    for (const path of PATHS) {
      const req = () => new Request("https://calendar.internal" + path, { method });
      const named = await env.CALENDAR.fetch(req()).then((r) => r.status);
      const fallback = await env.CALENDAR_DEFAULT.fetch(req()).then((r) => r.status);
      const key = `calendars:${named} default:${fallback}`;
      statuses[key] = (statuses[key] ?? 0) + 1;
    }
  return statuses;
}

async function notExposed(env: Env, call: Call, ctx: ReturnType<typeof contexts>, artifact: string) {
  const out: Record<string, string> = {};
  for (const name of NOT_EXPOSED)
    try {
      const r = (await call(name, {}, ctx(artifact))) as { ok?: boolean; code?: string } | undefined;
      out[name] = r && typeof r === "object" && "ok" in r ? "envelope:" + (r.ok ? "ok" : r.code) : "returned:" + typeof r;
    } catch (error) {
      out[name] = "threw:" + String((error as Error)?.name ?? "Error");
    }
  return out;
}

/**
 * Read-only probes of the TypeScript-private helpers of Calendars, which are not private at runtime: brainCall
 * forwards any Brain method name, and run hands the caller's callback the artifact's Durable Object stub.
 */
async function privateHelpers(env: Env, ctx: ReturnType<typeof contexts>, artifact: string) {
  const out: Record<string, unknown> = {};
  const c = ctx(artifact);
  try {
    const r = (await env.CALENDAR.brainCall!("jobStatus", c, { key: "0".repeat(64) })) as { ok?: boolean; code?: string };
    out.brainCallJobStatus = r?.ok ? "ok" : r?.code;
  } catch (error) {
    out.brainCallJobStatus = "threw:" + String((error as Error)?.name);
  }
  try {
    const r = (await env.CALENDAR.run!("head", c, {}, async (stub: { tombstonePin(): Promise<unknown> }) => ({ ok: true, value: { stubReached: true, tombstonePin: await stub.tombstonePin() } }))) as { ok?: boolean; value?: unknown; code?: string };
    out.runCallbackGetsObjectStub = r?.ok ? r.value : r?.code;
  } catch (error) {
    out.runCallbackGetsObjectStub = "threw:" + String((error as Error)?.name);
  }
  return out;
}

/** The first tick creates an anchor artifact; its tx 0 clock (lastEdited) is the plan's minute zero. */
async function anchor(call: Call, ctx: ReturnType<typeof contexts>, run: string): Promise<number> {
  const a = `${run}-anchor`;
  const created = (await call("create", { state: emptyState("UTC") }, ctx(a))) as { ok: boolean; code?: string };
  if (!created.ok) throw new Error("anchor create: " + created.code);
  const edited = (await call("lastEdited", { at: "0" }, ctx(a))) as { ok: boolean; code?: string; value?: { clockMs: number } };
  if (!edited.ok || !edited.value) throw new Error("anchor lastEdited: " + edited.code);
  return Math.floor(edited.value.clockMs / 60_000);
}

export async function tick(absolute: number, plan: Plan, env: Env): Promise<{ phase: string; result: unknown; anchor: number } | null> {
  const call: Call = (method, input, c) => env.CALENDAR[method]!(c, input);
  const ctx = contexts(() => Date.now());
  const r = plan.run;
  const zero = await anchor(call, ctx, r);
  const minute = absolute - zero;
  const done = await phase(minute, plan, call, ctx, r, env);
  return done && { ...done, anchor: zero };
}

async function phase(minute: number, plan: Plan, call: Call, ctx: ReturnType<typeof contexts>, r: string, env: Env): Promise<{ phase: string; result: unknown } | null> {
  if (minute >= plan.parityAt && minute < plan.parityAt + PARITY_TICKS) {
    const fetchStatuses = await probes(env);
    const run = await consumerRun(call, ctx, `${r}-${minute}`);
    const exposed = await notExposed(env, call, ctx, run.artifacts[0] as string);
    const helpers = await privateHelpers(env, ctx, run.artifacts[0] as string);
    const checks = await rpcChecks(call, ctx, `${r}-${minute}`, run);
    const destroyed = await destroyAll(call, ctx, run.artifacts);
    return { phase: "parity", result: { fetchStatuses, notExposed: exposed, privateHelpers: helpers, run, checks, destroyed } };
  }
  const k = minute - plan.setupAt;
  if (k >= 0 && k < POOL) {
    const out: Record<string, unknown> = {};
    for (const size of ["typical", "atLimit"] as const)
      for (const pool of ["r", "w"]) out[`${size}-${pool}${k}`] = await setupMeasured(call, ctx, `${r}-${size}-${pool}${k}`, STAGING_DATA[size]);
    const t = performance.now();
    const team = (await call("create", { state: JSON.parse(STAGING_DATA.team) }, ctx(`${r}-team-${k}`))) as { ok: boolean; code?: string };
    out.team = { ms: performance.now() - t, code: team.ok ? "ok" : team.code };
    return { phase: "setup", result: { k, ...out } };
  }
  const m = minute - plan.measureAt;
  if (m >= 0 && m < plan.ticks) {
    const p = m % POOL;
    const out: Record<string, unknown> = { m, p };
    for (const size of ["typical", "atLimit"] as const) {
      out[`${size}Read`] = await coldRead(call, ctx, `${r}-${size}-r${p}`);
      out[`${size}Apply`] = await coldApply(call, ctx, `${r}-${size}-w${p}`, m);
    }
    out.slots = await slots(call, ctx, `${r}-team-${p}`, STAGING_DATA.teamQueries);
    return { phase: "measure", result: out };
  }
  return null;
}

export default {
  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  },
  async scheduled(controller: { scheduledTime: number }, env: Env): Promise<void> {
    const minute = Math.floor(controller.scheduledTime / 60_000);
    const plan = JSON.parse(env.PLAN) as Plan;
    const started = Date.now();
    let text: string;
    try {
      const done = await tick(minute, plan, env);
      if (!done) return;
      text = JSON.stringify({ run: plan.run, minute, anchor: done.anchor, phase: done.phase, ms: Date.now() - started, result: done.result });
    } catch (error) {
      text = JSON.stringify({ run: plan.run, minute, phase: "error", ms: Date.now() - started, error: String((error as Error)?.stack ?? error).slice(0, 2000) });
    }
    const size = 4000;
    const n = Math.ceil(text.length / size);
    for (let i = 0; i < n; i++) console.log(`STAGING ${plan.run} ${minute} ${i + 1}/${n} ${text.slice(i * size, (i + 1) * size)}`);
  },
};
