// The tool registry: each tool is a name, a short agent-facing description, a Zod input schema (the
// contract's, plus the calendar id) and a run function that returns the typed outcome envelope. register()
// puts any list of them on an McpServer, so other tool modules (business days) plug in as one more list.
import type { McpServer, StandardSchemaWithJSON, CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Brain, CallerContext } from "@chiselkit/brain";

export type Failure = { ok: false; code: string; message: string; details?: Record<string, unknown> };
export type Outcome = { ok: true; value: unknown } | Failure;

/** What a tool may use: the Brain client and a fresh CallerContext for a calendar artifact. */
export type Host = {
  brain: Brain;
  context(calendar: string): CallerContext;
};

/** The code a schema refusal carries: the same one the kit would return for that input. */
export type RefusalCode = "InvalidRequest" | "InvalidEdit" | "InvalidQuery";

export type Tool = {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  /** Reads change nothing; writes take a requestId and are idempotent per requestId (Brain receipts). */
  readOnly: boolean;
  refusal: RefusalCode;
  run(input: never, host: Host): Promise<Outcome> | Outcome;
};

export function tool<T extends z.ZodObject>(spec: { name: string; title: string; description: string; input: T; readOnly: boolean; refusal?: RefusalCode; run(input: z.infer<T>, host: Host): Promise<Outcome> | Outcome }): Tool {
  return { refusal: "InvalidRequest", ...spec } as Tool;
}

/** Limits the MCP layer adds (docs/mcp.md): the hosted Worker's input guard, and a cap on one tool result. */
export const MCP_LIMITS = {
  /** Brain's journal delta cap; a larger input could never be committed (contract LIMITS.maxInputBytes). */
  maxInputBytes: 4 * 1024 * 1024,
  /** Bytes of JSON in one tool result. The result is sent twice (text and structuredContent) inside the SDK's 10 MB stdio frame. */
  maxResultBytes: 4 * 1024 * 1024,
} as const;

export const failure = (code: string, message: string, details?: Record<string, unknown>): Failure => (details === undefined ? { ok: false, code, message } : { ok: false, code, message, details });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value ?? null), "utf8");

/**
 * The advertised JSON Schema is the contract's (Zod's toJSONSchema), but the SDK's own validation is a
 * pass-through: the handler validates with Zod and refuses with the kit's typed code and issues, where the
 * SDK would answer with untyped text.
 */
function advertised(schema: z.ZodObject): StandardSchemaWithJSON {
  const convert = (io: "input" | "output") => (options: { target: string }) => z.toJSONSchema(schema, { target: options.target as "draft-2020-12", io, unrepresentable: "any" }) as Record<string, unknown>;
  return { "~standard": { version: 1, vendor: "chiselkit", validate: (value: unknown) => ({ value }), jsonSchema: { input: convert("input"), output: convert("output") } } } as unknown as StandardSchemaWithJSON;
}

function result(outcome: Outcome): CallToolResult {
  const size = bytes(outcome);
  if (outcome.ok && size > MCP_LIMITS.maxResultBytes)
    outcome = failure("ResultTooLarge", `the result is ${size} bytes of JSON; narrow the window or page the read`, { limit: "mcpResult", actual: size, max: MCP_LIMITS.maxResultBytes });
  const structured = outcome as unknown as Record<string, unknown>;
  return { content: [{ type: "text", text: JSON.stringify(outcome) }], structuredContent: structured, ...(outcome.ok ? {} : { isError: true }) };
}

export async function call(t: Tool, host: Host, args: unknown): Promise<CallToolResult> {
  try {
    const size = bytes(args);
    if (size > MCP_LIMITS.maxInputBytes) return result(failure("RequestTooLarge", `the input is ${size} bytes of JSON`, { limit: "input", actual: size, max: MCP_LIMITS.maxInputBytes }));
    const parsed = t.input.safeParse(args ?? {});
    if (!parsed.success)
      return result(failure(t.refusal, `the input does not match the ${t.name} schema`, { tool: t.name, issues: parsed.error.issues.slice(0, 8).map((i) => ({ path: i.path.map(String).join("."), message: i.message })) }));
    return result(await t.run(parsed.data as never, host));
  } catch {
    return result(failure("EngineUnavailable", "the calendar engine is unavailable; retry with the same requestId", { retryable: true, reason: "exception" }));
  }
}

export function register(server: McpServer, host: Host, tools: readonly Tool[]): void {
  const seen = new Set<string>();
  for (const t of tools) {
    if (seen.has(t.name)) throw new Error(`duplicate MCP tool ${t.name}`);
    seen.add(t.name);
    server.registerTool(
      t.name,
      {
        title: t.title,
        description: t.description,
        inputSchema: advertised(t.input),
        annotations: { readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (args: unknown) => call(t, host, args),
    );
  }
}
