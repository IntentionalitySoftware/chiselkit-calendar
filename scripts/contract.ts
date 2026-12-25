// npm run contract: writes contract/contract.ts and contract/contract.json from contract/source.ts. The
// contract is self-contained (no imports): TypeScript types and JSON Schemas derived from the kit's Zod
// schemas, the method table, error codes with the retryable list, every limit, and the release identity,
// pinned to the Brain commit and to a SHA-256 of the sources it was generated from. --check (part of
// npm run verify) fails when the committed files differ from a fresh generation.
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { BRAIN_LIMITS, ERRORS, LIMITS, METHODS, Actor, BusinessTimeResult, BusySource, CalendarContext, ChangeSet, DescribeResult, ExpandResult, ExportIcsPage, FindSlotsResult, FreeBusyResult, Instance, IntegrityReport, Revision, TraceResult, Tx, Written } from "../contract/source.ts";
import { WorkCalendar } from "../src/business.ts";
import { ENGINE, STATE_VERSION } from "../src/engine.ts";
import { TraceQuery } from "../src/inspect.ts";
import { ExternalInterval, PreferredRange, ReadWindow } from "../src/read.ts";
import * as S from "../src/schema.ts";
import { at, listFiles, sha256 } from "./lib/common.ts";

const check = process.argv.includes("--check");
type Schema = { [key: string]: any };

/** Files whose content defines the contract; their digest pins it. */
export function contractSources(): string[] {
  return [...listFiles(at("src")).map((f) => "src/" + f), "contract/source.ts", "package.json"].sort();
}
export function sourceDigest(): string {
  return sha256(contractSources().map((f) => `${f} ${sha256(readFileSync(at(f)))}\n`).join(""));
}

const cap = (name: string) => name[0]!.toUpperCase() + name.slice(1);
const names = Object.keys(METHODS) as (keyof typeof METHODS)[];

// Named schemas become $defs and TypeScript types; everything else is inlined.
const named: [string, z.ZodType][] = [
  ["CalendarContext", CalendarContext],
  ["Actor", Actor],
  ["Id", S.Id],
  ["CalTime", S.CalTime],
  ["ZoneName", S.ZoneName],
  ["Duration", S.Duration],
  ["CalAddress", S.CalAddress],
  ["TzdbVersion", S.TzdbVersion],
  ["Rrule", S.Rrule],
  ["Attendee", S.Attendee],
  ["RdateValue", S.RdateValue],
  ["Override", S.Override],
  ["Event", S.Event],
  ["Calendar", S.Calendar],
  ["Resource", S.Resource],
  ["Availability", S.Availability],
  ["State", S.State],
  ["EventPatch", S.EventPatch],
  ["Edit", S.Edit],
  ["AffectedWindow", S.Window],
  ["Change", S.Change],
  ["Tx", Tx],
  ["Revision", Revision],
  ["ChangeSet", ChangeSet],
  ["Written", Written],
  ["ReadWindow", ReadWindow],
  ["ExternalInterval", ExternalInterval],
  ["PreferredRange", PreferredRange],
  ["BusySource", BusySource],
  ["TraceQuery", TraceQuery],
  ["Instance", Instance],
  ["ExpandResult", ExpandResult],
  ["FreeBusyResult", FreeBusyResult],
  ["FindSlotsResult", FindSlotsResult],
  ["ExportIcsPage", ExportIcsPage],
  ["WorkCalendar", WorkCalendar],
  ["BusinessTimeResult", BusinessTimeResult],
  ["IntegrityReport", IntegrityReport],
  ["DescribeResult", DescribeResult],
  ["TraceResult", TraceResult],
];
/** A method's input or output: the shared name when the schema is one of the named ones, else its own name. */
const shared = new Map<z.ZodType, string>(named.map(([id, s]) => [s, id]));
const io = (n: keyof typeof METHODS, part: "input" | "output") => shared.get(METHODS[n][part]) ?? `${cap(n)}${part === "input" ? "Input" : "Value"}`;
for (const n of names)
  for (const part of ["input", "output"] as const) if (!shared.has(METHODS[n][part])) named.push([io(n, part), METHODS[n][part]]);
const aliases = names.flatMap((n) => (["input", "output"] as const).flatMap((part) => (io(n, part) === `${cap(n)}${part === "input" ? "Input" : "Value"}` ? [] : [`export type ${cap(n)}${part === "input" ? "Input" : "Value"} = ${io(n, part)};`])));

export function generate(): { ts: string; json: string } {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of named) registry.add(schema, { id });
  const out = z.toJSONSchema(registry, { target: "draft-2020-12", unrepresentable: "throw", uri: (id: string) => `#/$defs/${id}` }) as { schemas: Record<string, Schema> };
  const defs: Record<string, Schema> = {};
  for (const [id] of named) {
    const { $schema: _s, $id: _i, ...rest } = out.schemas[id] as Schema;
    defs[id] = rest;
  }
  const digest = sourceDigest();
  const errors = Object.fromEntries(Object.entries(ERRORS).map(([code, [retryable, description, source]]) => [code, { retryable, description, source }]));
  const codes = Object.keys(ERRORS);
  const contract = {
    version: 1,
    package: "@chiselkit/calendar",
    engine: ENGINE.version,
    tzdb: ENGINE.tzdb,
    state: STATE_VERSION,
    brainCommit: ENGINE.brain,
    sourceSha256: digest,
    service: "Calendars",
    context: { $ref: "#/$defs/CalendarContext" },
    methods: Object.fromEntries(names.map((n) => [n, { kind: METHODS[n].kind, write: METHODS[n].write, description: METHODS[n].description, input: { $ref: `#/$defs/${io(n, "input")}` }, output: { $ref: `#/$defs/${io(n, "output")}` } }])),
    errors,
    retryable: codes.filter((c) => ERRORS[c]![0]),
    limits: LIMITS,
    $defs: defs,
  };
  const json = JSON.stringify(contract, null, 2) + "\n";

  const lines = [
    `// Generated by scripts/contract.ts from @chiselkit/calendar. Do not edit.`,
    `// Engine ${ENGINE.version}; Brain ${ENGINE.brain}; sources sha256 ${digest}.`,
    `// Self-contained: no imports. Validate untrusted values with SCHEMAS (JSON Schema draft 2020-12) or call the Worker, which validates every input.`,
    "",
    ...Object.entries(defs).flatMap(([name, schema]) => [...doc(schema), `export type ${name} = ${tsType(schema)};`]),
    ...aliases,
    `export type ErrorCode = ${codes.map((c) => JSON.stringify(c)).join(" | ")};`,
    "export type Failure = { ok: false; code: ErrorCode; message: string; details?: Record<string, unknown> };",
    "export type Outcome<T> = { ok: true; value: T } | Failure;",
    "export type MethodName = keyof CalendarsContract;",
    "/** The hosted Worker's private WorkerEntrypoint (Service Binding only). Every method returns the typed envelope. */",
    "export interface CalendarsContract {",
    ...names.flatMap((n) => [`  /** ${METHODS[n].description} */`, `  ${n}(ctx: CalendarContext, input: ${cap(n)}Input): Promise<Outcome<${cap(n)}Value>>;`]),
    "}",
    `export const CONTRACT = ${JSON.stringify({ version: 1, package: contract.package, service: contract.service, engine: contract.engine, tzdb: contract.tzdb, state: contract.state, brainCommit: contract.brainCommit, sourceSha256: digest })} as const;`,
    `export const ENGINE = ${JSON.stringify(ENGINE.version)};`,
    `export const METHODS = ${JSON.stringify(names)} as const;`,
    `export const WRITE_METHODS = ${JSON.stringify(names.filter((n) => METHODS[n].write))} as const;`,
    `export const READ_METHODS = ${JSON.stringify(names.filter((n) => METHODS[n].kind === "read"))} as const;`,
    `export const ERROR_CODES = ${JSON.stringify(codes)} as const;`,
    `export const RETRYABLE = ${JSON.stringify(contract.retryable)} as const;`,
    `export const ERRORS = ${JSON.stringify(errors, null, 2)} as const;`,
    `export const LIMITS = ${JSON.stringify(LIMITS, null, 2)} as const;`,
    `export const BRAIN_LIMITS = LIMITS.brain;`,
    `export const SCHEMAS = ${JSON.stringify({ context: contract.context, methods: Object.fromEntries(names.map((n) => [n, { input: { $ref: `#/$defs/${io(n, "input")}` }, output: { $ref: `#/$defs/${io(n, "output")}` } }])), $defs: defs })} as const;`,
    "",
  ];
  void BRAIN_LIMITS;
  return { ts: lines.join("\n"), json };
}

function doc(schema: Schema): string[] {
  return typeof schema.description === "string" ? [`/** ${schema.description.replaceAll("*/", "*\\/")} */`] : [];
}

function key(k: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
}

export function tsType(schema: Schema): string {
  if (Object.keys(schema).filter((k) => k !== "description").length === 0) return "unknown";
  if (schema.$ref) return (schema.$ref as string).split("/").pop() as string;
  if ("const" in schema) return JSON.stringify(schema.const);
  if (schema.enum) return (schema.enum as unknown[]).map((v) => JSON.stringify(v)).join(" | ");
  if (schema.oneOf || schema.anyOf) return (schema.oneOf ?? schema.anyOf).map((s: Schema) => "(" + tsType(s) + ")").join(" | ");
  if (schema.allOf) return schema.allOf.map((s: Schema) => "(" + tsType(s) + ")").join(" & ");
  const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
  return types
    .map((type) => {
      switch (type) {
        case "string":
          return "string";
        case "integer":
        case "number":
          return "number";
        case "boolean":
          return "boolean";
        case "null":
          return "null";
        case "array":
          if (schema.prefixItems) return "[" + schema.prefixItems.map(tsType).join(", ") + "]";
          return "Array<" + (schema.items ? tsType(schema.items) : "unknown") + ">";
        case "object": {
          const required = new Set<string>(schema.required ?? []);
          const fields = Object.entries((schema.properties ?? {}) as Record<string, Schema>).map(([k, s]) => `${key(k)}${required.has(k) ? "" : "?"}: ${tsType(s)}`);
          const extra = schema.additionalProperties;
          if (extra && typeof extra === "object") fields.push(`[key: string]: ${Object.keys(extra).length ? (fields.length ? "unknown" : tsType(extra)) : "unknown"}`);
          return fields.length ? "{ " + fields.join("; ") + " }" : "Record<string, never>";
        }
        default:
          throw new Error("schema type " + String(type) + " in " + JSON.stringify(schema).slice(0, 200));
      }
    })
    .join(" | ");
}

if (import.meta.main) {
  const { ts, json } = generate();
  const files: [string, string][] = [
    [at("contract", "contract.ts"), ts],
    [at("contract", "contract.json"), json],
  ];
  let stale = false;
  for (const [path, text] of files) {
    if (check) {
      let old = "";
      try {
        old = readFileSync(path, "utf8");
      } catch {}
      if (old !== text) {
        console.error(`${path.slice(at().length + 1)} differs from a fresh generation (a source, the engine or a limit changed); run npm run contract and commit the result`);
        stale = true;
      }
    } else writeFileSync(path, text);
  }
  if (stale) process.exit(1);
  console.log(`contract: ${names.length} methods, ${Object.keys(ERRORS).length} error codes, engine ${ENGINE.version}, sources ${sourceDigest().slice(0, 12)}${check ? " (unchanged)" : " (written)"}`);
}
