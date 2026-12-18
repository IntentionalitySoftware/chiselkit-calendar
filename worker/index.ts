// The hosted Calendar Worker (Cloudflare Durable Objects adapter). One SQLite Durable Object per calendar
// artifact (CalendarObject, a Brain BrainObject running the calendar backend) behind one private
// WorkerEntrypoint (Calendars) that host apps reach through a Service Binding only: no routes, no
// workers.dev, no preview URLs, and the default fetch answers 404 (scripts/release-check.ts enforces it).
// Every method returns the typed envelope; a trap, reset or overload becomes EngineUnavailable. Brain checks
// the CallerContext, the tenant pin and the role on every call, including the domain reads, which run
// inside the artifact's own object. The Worker logs nothing.
//
// RPC surface: workerd exposes every method on an exported class's prototype chain to anyone holding a
// binding or stub, whatever its TypeScript visibility. So Calendars' prototype holds exactly the contract's
// methods (and the fetch handler), its helpers are module functions, CalendarObject's own helpers are
// #private, and no method ever hands a caller a Durable Object stub. The release check derives both
// classes' surfaces from their prototype chains in workerd and requires them to equal RPC_SURFACE.
import { WorkerEntrypoint } from "cloudflare:workers";
import { Artifact, client, type Brain, type BrainOptions, type CallerContext, type Json } from "@chiselkit/brain";
import { BrainObject, cloudflareStorage } from "@chiselkit/brain/cloudflare";
import type * as C from "../contract/contract.ts";
import { BusySource, LIMITS, type MethodName } from "../contract/source.ts";
import { calendarBackend, readCalendarAcross, readCalendarAt, type CalendarRead } from "../src/brain.ts";
import { engineCheck } from "../src/engine.ts";
import { TZDB_VERSION } from "../src/tz/table.ts";
import type { State } from "../src/schema.ts";
import { z } from "zod";

type Outcome = { ok: true; value: unknown } | { ok: false; code: string; message: string; details?: Record<string, unknown> };
type ReadMethod = "expand" | "freeBusy" | "findSlots" | "exportIcs";
type Fault = "throw" | "reset";

/** Test-only binding (the local workerd test artifact): a fixed Brain clock and seed, and fault injection. Never deployed (release check). */
type TestBinding = { nowMs: number; seed: string; faults?: boolean };
interface Env {
  ARTIFACTS: DurableObjectNamespace<CalendarObject>;
  CALENDAR_TEST?: TestBinding;
}

const fail = (code: string, message: string, details?: Record<string, unknown>): Outcome => (details === undefined ? { ok: false, code, message } : { ok: false, code, message, details });

/** A failure the caller should retry with the same requestId. Carries no user content. */
function unavailable(error?: unknown): Outcome {
  const e = (error ?? {}) as { overloaded?: unknown; durableObjectReset?: unknown };
  const reason = e.overloaded === true ? "overloaded" : e.durableObjectReset === true ? "reset" : "exception";
  return fail("EngineUnavailable", "the calendar engine is unavailable; retry", { retryable: true, reason });
}

function brainOptions(env: Env): BrainOptions & { now: () => number; seed: () => string } {
  const test = env.CALENDAR_TEST;
  return test
    ? { backend: calendarBackend, timeZone: "UTC", now: () => test.nowMs, seed: () => test.seed }
    : { backend: calendarBackend, timeZone: "UTC", now: () => Date.now(), seed: () => crypto.randomUUID() };
}

/**
 * What an object is for, from the name it was reached by (ctx.id.name; every stub here comes from
 * getByName). "artifact:<id>" holds a calendar and answers call, query, migrate and injectFault;
 * "tombstone:<id>" is Brain's tombstone registry and answers markTombstone and tombstonePin. A method of
 * the other role is refused, so an artifact's stub cannot write a tombstone into the artifact. An object
 * whose name is unknown keeps every method (the namespace is bound only in this Worker).
 */
type Role = "artifact" | "tombstone" | undefined;
const roleOf = (name: string | undefined): Role => (name?.startsWith("artifact:") ? "artifact" : name?.startsWith("tombstone:") ? "tombstone" : undefined);

export class CalendarObject extends BrainObject {
  readonly #state: DurableObjectState;
  readonly #bindings: Env;
  readonly #options: BrainOptions & { now: () => number; seed: () => string };
  readonly #role: Role;
  #fault: Fault | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    const options = brainOptions(env);
    super(ctx, env, options);
    this.#state = ctx;
    this.#bindings = env;
    this.#options = options;
    this.#role = roleOf(ctx.id.name);
  }

  #only(role: Exclude<Role, undefined>, method: string): void {
    if (this.#role !== undefined && this.#role !== role) throw new Error(`${method} is refused on ${this.#role} objects`);
  }

  /** Brain on this artifact for the kit-owned reads: every call goes through Brain's context, tenant and role checks. */
  #brain(): Brain {
    return client((ctx, method, input) => this.call(ctx, method, input));
  }

  #trip(): void {
    const f = this.#fault;
    this.#fault = undefined;
    if (f === "reset") this.#state.abort("test fault");
    if (f === "throw") throw new Error("test fault");
  }

  override async call(ctx: CallerContext, method: Parameters<BrainObject["call"]>[1], input: unknown) {
    this.#only("artifact", "call");
    this.#trip();
    return super.call(ctx, method, input);
  }

  override async markTombstone(pin: Parameters<BrainObject["markTombstone"]>[0]) {
    this.#only("tombstone", "markTombstone");
    return super.markTombstone(pin);
  }

  override async tombstonePin() {
    this.#only("tombstone", "tombstonePin");
    return super.tombstonePin();
  }

  /** A domain read at an optional tx: Brain read → restore → the pure read; freeBusy and findSlots may add busy time from other artifacts. */
  async query(ctx: CallerContext, query: { [key: string]: Json }, sources: BusySource[] = []): Promise<Outcome> {
    this.#only("artifact", "query");
    try {
      this.#trip();
      if (sources.length === 0) {
        const r = await readCalendarAt(this.#brain(), ctx, query);
        return r.ok && (query.read === "freeBusy" || query.read === "findSlots") ? { ok: true, value: { ...r.value, sources: [] } } : r;
      }
      return await readCalendarAcross(this.#brain(), ctx, query, sources, async (src, fq) => {
        const stub = this.#bindings.ARTIFACTS.getByName("artifact:" + src.ctx.artifact);
        return (await stub.query(src.ctx, src.at === undefined ? fq : { ...fq, at: src.at })) as C.Outcome<CalendarRead> as never;
      });
    } catch (error) {
      return unavailable(error);
    }
  }

  /**
   * After EngineMismatch: when Brain cannot reproduce the journal's recorded digest under this release
   * (a tzdb change moved an instant some past edit computed), a manager or system caller re-identifies
   * the journal at its replayed head (Brain's migrate option, recorded in its migrations table). Then, if
   * the calendar is stamped with an older tzdb, the migrate edit moves it to this release's tzdb as one
   * journaled transaction. Each step is explicit and nothing moves without it.
   */
  async migrate(ctx: CallerContext, input: { requestId?: unknown }): Promise<Outcome> {
    this.#only("artifact", "migrate");
    try {
      let journal: "replayed" | "reidentified" = "replayed";
      let read = (await this.call(ctx, "read", {})) as Outcome;
      if (!read.ok && read.code === "EngineMismatch" && read.details?.reason === undefined) {
        if (ctx?.role !== "manager" && ctx?.role !== "system") return fail("RoleForbidden", "re-identifying a journal needs a manager or system caller", { reason: "migrate" });
        const registry = (id: string) => this.#bindings.ARTIFACTS.getByName("tombstone:" + id);
        const migrating = new Artifact(cloudflareStorage(this.#state, registry), { ...this.#options, migrate: true, retain: (task) => this.#state.waitUntil(task) });
        const r = (await migrating.call(ctx, "read", {})) as Outcome;
        if (!r.ok) return r;
        journal = "reidentified";
        read = (await this.call(ctx, "read", {})) as Outcome;
      }
      if (!read.ok) return read;
      if (ctx.role === "viewer") return fail("RoleForbidden", "a viewer cannot migrate a calendar", { reason: "migrate" });
      const head = read.value as { tx: string; digest: string; engine: string; state: State };
      const stale = engineCheck(head.state);
      if (stale === undefined) return { ok: true, value: { tx: head.tx, digest: head.digest, engine: head.engine, journal, migrated: null, written: null } };
      if (stale.details?.reason !== "older") return stale;
      const written = (await this.call(ctx, "apply", { requestId: input?.requestId, edits: [{ op: "migrate", tzdb: TZDB_VERSION }] })) as Outcome;
      if (!written.ok) return written;
      const w = written.value as { tx: string; digest: string; engine: string };
      return { ok: true, value: { tx: w.tx, digest: w.digest, engine: w.engine, journal, migrated: { from: head.state.tzdb, to: TZDB_VERSION }, written: w } };
    } catch (error) {
      return unavailable(error);
    }
  }

  /** Test-only (CALENDAR_TEST.faults): make the next call throw inside this object, or reset it mid-call. */
  async injectFault(kind: Fault): Promise<boolean> {
    this.#only("artifact", "injectFault");
    if (!this.#bindings.CALENDAR_TEST?.faults) return false;
    this.#fault = kind;
    return true;
  }
}

const Sources = z.array(BusySource).max(LIMITS.maxBusySources);
type ObjectCall = (stub: DurableObjectStub<CalendarObject>, ctx: CallerContext, input: Record<string, unknown>) => Promise<unknown>;

/** The entrypoint's routing, as module functions: a prototype method would be callable over RPC, private or not, and would hand its callback a stub. */
async function route(env: Env, method: MethodName, ctx: unknown, input: unknown, call: ObjectCall): Promise<Outcome> {
  try {
    const c = ctx as CallerContext | undefined;
    const body = (input ?? {}) as Record<string, unknown>;
    if (!c || typeof c !== "object" || typeof c.artifact !== "string") return fail("InvalidContext", "InvalidContext", { reason: "shape" });
    if (typeof body !== "object" || Array.isArray(body)) return fail("InvalidRequest", "the input must be an object");
    const bytes = new TextEncoder().encode(JSON.stringify(body)).length;
    if (bytes > LIMITS.maxInputBytes) return fail("RequestTooLarge", `the input is ${bytes} bytes of JSON`, { limit: "input", actual: bytes, max: LIMITS.maxInputBytes });
    const target = method === "fork" ? (body.target as CallerContext | undefined)?.artifact : c.artifact;
    if (typeof target !== "string") return fail("InvalidContext", "InvalidContext", { reason: "shape", field: "target" });
    return (await call(env.ARTIFACTS.getByName("artifact:" + target), c, body)) as Outcome;
  } catch (error) {
    return unavailable(error);
  }
}
function brainCall<T>(env: Env, method: MethodName, ctx: C.CalendarContext, input: unknown) {
  const brainMethod = method === "traceInstance" ? "trace" : method;
  return route(env, method, ctx, input, (stub, c, i) => stub.call(c, brainMethod as never, i)) as Promise<C.Outcome<T>>;
}
function readCall<T>(env: Env, method: ReadMethod, ctx: C.CalendarContext, input: unknown) {
  return route(env, method, ctx, input, (stub, c, i) => {
    const { sources, ...rest } = i;
    if (sources !== undefined && method !== "freeBusy" && method !== "findSlots") return Promise.resolve(fail("InvalidQuery", `${method} takes no sources`));
    const parsed = Sources.safeParse(sources ?? []);
    if (!parsed.success) return Promise.resolve(fail(sources instanceof Array && sources.length > LIMITS.maxBusySources ? "QueryTooLarge" : "InvalidQuery", "sources must be at most maxBusySources { ctx, at? } entries", { read: method, limit: "sources", max: LIMITS.maxBusySources }));
    return stub.query(c, { ...(rest as { [key: string]: Json }), read: method }, parsed.data as BusySource[]);
  }) as Promise<C.Outcome<T>>;
}

/**
 * The private entrypoint. Inputs pass to Brain (and through it to the kit) unchanged, so a refusal is the
 * same typed failure a Node host would return; the Worker adds only routing, the input size guard and
 * EngineUnavailable for anything that throws.
 */
export class Calendars extends WorkerEntrypoint<Env> implements C.CalendarsContract {
  /** RPC only: an HTTP request through the binding gets 404 too. */
  override async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  }
  create(ctx: C.CalendarContext, input: C.CreateInput) {
    return brainCall<C.CreateValue>(this.env, "create", ctx, input);
  }
  head(ctx: C.CalendarContext, input: C.HeadInput) {
    return brainCall<C.HeadValue>(this.env, "head", ctx, input);
  }
  read(ctx: C.CalendarContext, input: C.ReadInput) {
    return brainCall<C.ReadValue>(this.env, "read", ctx, input);
  }
  apply(ctx: C.CalendarContext, input: C.ApplyInput) {
    return brainCall<C.ApplyValue>(this.env, "apply", ctx, input);
  }
  revertTo(ctx: C.CalendarContext, input: C.RevertToInput) {
    return brainCall<C.RevertToValue>(this.env, "revertTo", ctx, input);
  }
  changesSince(ctx: C.CalendarContext, input: C.ChangesSinceInput) {
    return brainCall<C.ChangesSinceValue>(this.env, "changesSince", ctx, input);
  }
  describe(ctx: C.CalendarContext, input: C.DescribeInput) {
    return brainCall<C.DescribeValue>(this.env, "describe", ctx, input);
  }
  traceInstance(ctx: C.CalendarContext, input: C.TraceInstanceInput) {
    return brainCall<C.TraceInstanceValue>(this.env, "traceInstance", ctx, input);
  }
  verifyIntegrity(ctx: C.CalendarContext, input: C.VerifyIntegrityInput) {
    return brainCall<C.VerifyIntegrityValue>(this.env, "verifyIntegrity", ctx, input);
  }
  lastEdited(ctx: C.CalendarContext, input: C.LastEditedInput) {
    return brainCall<C.LastEditedValue>(this.env, "lastEdited", ctx, input);
  }
  fork(ctx: C.CalendarContext, input: C.ForkInput) {
    return brainCall<C.ForkValue>(this.env, "fork", ctx, input);
  }
  destroy(ctx: C.CalendarContext, input: C.DestroyInput) {
    return brainCall<C.DestroyValue>(this.env, "destroy", ctx, input);
  }
  expand(ctx: C.CalendarContext, input: C.ExpandInput) {
    return readCall<C.ExpandValue>(this.env, "expand", ctx, input);
  }
  freeBusy(ctx: C.CalendarContext, input: C.FreeBusyInput) {
    return readCall<C.FreeBusyValue>(this.env, "freeBusy", ctx, input);
  }
  findSlots(ctx: C.CalendarContext, input: C.FindSlotsInput) {
    return readCall<C.FindSlotsValue>(this.env, "findSlots", ctx, input);
  }
  exportIcs(ctx: C.CalendarContext, input: C.ExportIcsInput) {
    return readCall<C.ExportIcsValue>(this.env, "exportIcs", ctx, input);
  }
  migrate(ctx: C.CalendarContext, input: C.MigrateInput) {
    return route(this.env, "migrate", ctx, input, (stub, c, i) => stub.migrate(c, i)) as Promise<C.Outcome<C.MigrateValue>>;
  }
}

/** No public HTTP surface: the only way in is the Calendars Service Binding. */
export default {
  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  },
};
