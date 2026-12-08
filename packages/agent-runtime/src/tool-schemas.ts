import { convertSchemaToJsonSchema } from "@tanstack/ai";
import type { z } from "zod";

/**
 * Tool schemas that every model provider accepts.
 *
 * The full advertised tool list goes out with EVERY turn, so one schema a
 * provider rejects fails every turn on that provider — including turns that
 * never call that tool, which is what makes it hard to diagnose. The rules
 * (docs/chess-prompts.md § Portable tool schemas):
 *
 *   1. Each tool has ONE canonical schema in a small portable subset, checked
 *      by {@link assertPortableToolSchema} when the tool is defined.
 *   2. Each wire gets a lowered COPY of it at send time. OpenAI strict and
 *      Anthropic need closed objects (TanStack's adapters already do that).
 *      Gemini's function-declaration schema rejects most of what strict mode
 *      requires, so Gemini-family targets get {@link withGeminiToolSchemas}.
 */

/** Safe on every provider: Gemini caps names at 64 and wants a leading letter or `_`. */
const PORTABLE_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
/** Gemini's property-name rule; also safe everywhere else. */
const PORTABLE_PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Keywords outside the portable subset, each with the Zod spelling that produces it. */
const NON_PORTABLE_KEYWORDS = new Map<string, string>([
  ["const", "z.literal() emits `const`; use z.enum([value]) instead"],
  ["oneOf", "z.discriminatedUnion() emits `oneOf`; use one object with a z.enum() kind field"],
  ["allOf", "use one z.object() with all the fields"],
  ["not", "describe the constraint in the field description instead"],
  [
    "$ref",
    "recursive or reused schemas (z.lazy, registries) emit `$ref`; inline a non-recursive shape",
  ],
  ["$defs", "recursive or reused schemas emit `$defs`; inline a non-recursive shape"],
  ["definitions", "recursive or reused schemas emit `definitions`; inline a non-recursive shape"],
  ["patternProperties", "use named properties instead"],
  [
    "propertyNames",
    "z.record() emits `propertyNames`; use named properties or an array of {key, value}",
  ],
  ["if", "conditional schemas are not portable"],
  ["then", "conditional schemas are not portable"],
  ["else", "conditional schemas are not portable"],
  ["prefixItems", "z.tuple() is not portable; use an object with named fields"],
  ["additionalItems", "z.tuple() is not portable; use an object with named fields"],
]);

type JsonObject = Record<string, unknown>;

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isUnboundedNumber = (value: unknown): boolean =>
  typeof value === "number" && Math.abs(value) >= Number.MAX_SAFE_INTEGER;

const checkNode = (node: unknown, path: string, issues: string[], root = false): void => {
  if (!isJsonObject(node)) {
    issues.push(`${path}: boolean or non-object schema — give the field a concrete Zod type`);
    return;
  }
  if (!("type" in node) && !("enum" in node) && !("anyOf" in node)) {
    issues.push(`${path}: has no type (z.any()/z.unknown()) — give the field a concrete Zod type`);
  }
  for (const [keyword, fix] of NON_PORTABLE_KEYWORDS) {
    if (keyword in node) issues.push(`${path}: uses \`${keyword}\` — ${fix}`);
  }
  if (Array.isArray(node.type)) {
    issues.push(
      `${path}: \`type\` is an array (${JSON.stringify(node.type)}), which Gemini rejects — ` +
        ".nullable()/.nullish() and z.union() of scalars emit it; use .optional() for an " +
        "omittable field, or split the field",
    );
  }
  if (node.type === "null") {
    issues.push(`${path}: z.null() field — remove it; a field that is always null carries nothing`);
  }
  if (
    Array.isArray(node.anyOf) &&
    node.anyOf.some((variant) => isJsonObject(variant) && variant.type === "null")
  ) {
    issues.push(
      `${path}: nullable field (.nullable()/.nullish()) — use .optional() instead; the wire ` +
        "adds null itself where a provider needs it",
    );
  }
  if (Array.isArray(node.enum) && node.enum.some((value) => typeof value !== "string")) {
    issues.push(
      `${path}: \`enum\` has non-string values — use string values (Gemini accepts only those)`,
    );
  }
  if ("additionalProperties" in node && node.additionalProperties !== false) {
    issues.push(
      `${path}: open object (z.looseObject()/z.record()/.passthrough()) — use z.object() with named fields`,
    );
  }
  if (
    node.type === "integer" &&
    (isUnboundedNumber(node.minimum) || isUnboundedNumber(node.maximum))
  ) {
    issues.push(
      `${path}: unbounded integer (a bare .int() emits ±2^53-1) — give it explicit .min() and .max()`,
    );
  }
  if (node.type === "object") {
    if (!isJsonObject(node.properties)) {
      issues.push(`${path}: object without \`properties\` — use z.object() with named fields`);
    } else if (!root && Object.keys(node.properties).length === 0) {
      // Only an argument-less tool's ROOT may be empty: the Gemini wire drops it.
      issues.push(`${path}: empty object (z.object({})) — Gemini rejects it; remove the field`);
    } else {
      for (const [name, child] of Object.entries(node.properties)) {
        if (!PORTABLE_PROPERTY_NAME.test(name)) {
          issues.push(`${path}.${name}: property name must match ${PORTABLE_PROPERTY_NAME}`);
        }
        checkNode(child, `${path}.${name}`, issues);
      }
    }
  }
  if (node.type === "array") {
    if (!isJsonObject(node.items)) {
      issues.push(`${path}: array needs a single \`items\` schema (no tuples)`);
    } else {
      checkNode(node.items, `${path}[]`, issues);
    }
  }
  if (Array.isArray(node.anyOf)) {
    node.anyOf.forEach((variant, index) => {
      checkNode(variant, `${path}.anyOf[${index}]`, issues);
    });
  }
};

/**
 * Every way `jsonSchema` (an input schema already converted to JSON Schema)
 * falls outside the portable subset. Empty means portable.
 */
const findToolSchemaIssues = (jsonSchema: unknown): string[] => {
  const issues: string[] = [];
  if (!isJsonObject(jsonSchema) || jsonSchema.type !== "object" || "anyOf" in jsonSchema) {
    // Anthropic's converter keeps only `properties`/`required` of the root, so a
    // root union would silently lose every variant; xAI rejects it outright.
    issues.push(
      "input: the root must be a plain z.object() — no root union, discriminated union, or record",
    );
    if (!isJsonObject(jsonSchema)) return issues;
  }
  checkNode(jsonSchema, "input", issues, true);
  return issues;
};

/**
 * Throw a clear error when a tool's name or input schema is outside the portable
 * subset. Called by `defineTool`, so a non-portable tool fails when its module
 * loads (in tests and in dev) instead of as a provider 400 on every model turn.
 */
export const assertPortableToolSchema = (name: string, inputSchema: z.ZodType): void => {
  const issues: string[] = [];
  if (!PORTABLE_TOOL_NAME.test(name)) {
    issues.push(`name: must match ${PORTABLE_TOOL_NAME} (letters, digits, _ and -, at most 64)`);
  }
  issues.push(...findToolSchemaIssues(convertSchemaToJsonSchema(inputSchema)));
  if (issues.length === 0) return;
  throw new Error(
    `Tool "${name}" is not portable across model providers — every provider receives every ` +
      "tool on every turn, so one rejected schema fails the whole turn:\n" +
      issues.map((issue) => `  - ${issue}`).join("\n") +
      "\nSee docs/chess-prompts.md § Portable tool schemas.",
  );
};

// ── Per-wire lowering: Gemini ─────────────────────────────────────────────────

/**
 * The fields of Gemini's function-declaration `Schema`
 * (https://ai.google.dev/api/caching#Schema). Lowering keeps only these: an
 * unknown field ("Unknown name …") fails the request, and a denylist always
 * misses one (`exclusiveMinimum` from `.positive()`, `multipleOf`, `title`s from
 * MCP servers). Zod still enforces every dropped constraint on the arguments.
 */
const GEMINI_SCHEMA_FIELDS = new Set([
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "enum",
  "maxItems",
  "minItems",
  "properties",
  "required",
  "minProperties",
  "maxProperties",
  "minLength",
  "maxLength",
  "pattern",
  "example",
  "anyOf",
  "propertyOrdering",
  "default",
  "items",
  "minimum",
  "maximum",
]);
/** String formats Gemini's function-declaration schema defines. */
const GEMINI_STRING_FORMATS = new Set(["date-time", "enum"]);

const isNullSchema = (node: unknown): boolean => isJsonObject(node) && node.type === "null";

/**
 * A copy of one JSON Schema node in the dialect Gemini's function declarations
 * accept (LiteLLM's `build_vertex_schema` rules). Null is spelled
 * `nullable: true` wherever JSON Schema spells it — `["T","null"]`, a `null`
 * enum member, an `anyOf` `{"type":"null"}` branch (TanStack's strict widening
 * emits all three). Other type arrays and `oneOf` become `anyOf`; `const`
 * becomes a one-value `enum`; beside `anyOf` only `description` survives;
 * `properties`/`required` only on objects; only Gemini's own fields and
 * formats. Never mutates its input.
 */
export const lowerSchemaForGemini = (node: unknown, inheritedNullable = false): unknown => {
  if (Array.isArray(node)) return node.map((child) => lowerSchemaForGemini(child));
  if (!isJsonObject(node)) return node;
  const out: JsonObject = {};
  let nullable = inheritedNullable || node.nullable === true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "oneOf" && !("anyOf" in node)) {
      out.anyOf = value;
      continue;
    }
    if (key === "const") {
      if (!("enum" in node)) out.enum = [value];
      continue;
    }
    if (!GEMINI_SCHEMA_FIELDS.has(key)) continue;
    if (key === "format" && typeof value === "string" && !GEMINI_STRING_FORMATS.has(value)) {
      continue;
    }
    out[key] = value;
  }

  if (Array.isArray(out.type)) {
    const nonNull = out.type.filter((type) => type !== "null");
    if (nonNull.length < out.type.length) nullable = true;
    if (nonNull.length === 0) {
      out.type = "null";
    } else if (nonNull.length === 1) {
      out.type = nonNull[0];
    } else {
      delete out.type;
      out.anyOf = nonNull.map((type) => ({ type }));
    }
  }
  if (Array.isArray(out.enum) && out.enum.includes(null)) {
    nullable = true;
    out.enum = out.enum.filter((value) => value !== null);
  }
  if (Array.isArray(out.anyOf)) {
    const variants = out.anyOf.filter((variant) => !isNullSchema(variant));
    if (variants.length < out.anyOf.length) nullable = true;
    if (variants.length === 0) return { type: "null" };
    if (variants.length === 1) {
      // `anyOf: [X, {type: "null"}]` is just a nullable X.
      const merged = lowerSchemaForGemini(variants[0], nullable);
      if (
        isJsonObject(merged) &&
        typeof out.description === "string" &&
        !("description" in merged)
      ) {
        return { ...merged, description: out.description };
      }
      return merged;
    }
    const anyOf: JsonObject = {
      anyOf: variants.map((variant) => lowerSchemaForGemini(variant, nullable)),
    };
    if (typeof out.description === "string") anyOf.description = out.description;
    return anyOf;
  }

  if (out.type === "object" && isJsonObject(out.properties)) {
    out.properties = Object.fromEntries(
      Object.entries(out.properties).map(([name, child]) => [name, lowerSchemaForGemini(child)]),
    );
  } else {
    delete out.properties;
    delete out.required;
  }
  if (out.type === "array" && "items" in out) out.items = lowerSchemaForGemini(out.items);
  else delete out.items;
  if (nullable) out.nullable = true;
  return out;
};

/** A root object with no properties — the shape of a no-argument tool. */
const isEmptyObjectSchema = (schema: unknown): boolean =>
  isJsonObject(schema) &&
  schema.type === "object" &&
  (!isJsonObject(schema.properties) || Object.keys(schema.properties).length === 0);

/**
 * Lower one wire-format function tool for Gemini, in place: the schema per
 * {@link lowerSchemaForGemini}, strict mode off (the lowered schema is no longer
 * strict-shaped), and an argument-less tool sent with no `parameters` at all,
 * because Gemini rejects an object schema with empty `properties`.
 *
 * Strict mode off is spelled per wire: Chat Completions defaults to
 * non-strict, so `strict` is dropped; Responses may treat a missing `strict` as
 * `true`, so it is sent as `false` there.
 */
const lowerFunctionForGemini = (fn: JsonObject, wire: "chat" | "responses"): void => {
  if (wire === "responses") fn.strict = false;
  else delete fn.strict;
  if (!("parameters" in fn)) return;
  if (fn.parameters === null || isEmptyObjectSchema(fn.parameters)) {
    delete fn.parameters;
    return;
  }
  fn.parameters = lowerSchemaForGemini(fn.parameters);
};

/**
 * Lower the `tools` of one request body for Gemini. Handles both wire shapes:
 * Chat Completions / OpenRouter (`{ type: "function", function: { parameters } }`)
 * and Responses (`{ type: "function", parameters }`). Returns whether anything
 * was present to lower.
 */
export const lowerRequestToolsForGemini = (body: unknown): boolean => {
  if (!isJsonObject(body) || !Array.isArray(body.tools)) return false;
  let lowered = false;
  for (const tool of body.tools) {
    if (!isJsonObject(tool) || tool.type !== "function") continue;
    if (isJsonObject(tool.function)) lowerFunctionForGemini(tool.function, "chat");
    else lowerFunctionForGemini(tool, "responses");
    lowered = true;
  }
  return lowered;
};

/**
 * A `fetch` that lowers the request's tool schemas for a Gemini-family target
 * before sending. The adapter still converts schemas the way it always does —
 * OpenAI wires null-widen optional fields for strict mode and TanStack
 * un-widens the model's `null`s before Zod validates — so this only re-spells
 * the wire copy (`["integer","null"]` → `integer` + `nullable`) and never
 * changes which arguments validate.
 */
export const withGeminiToolSchemas =
  (inner: typeof fetch = fetch): typeof fetch =>
  async (input, init) => {
    const source =
      typeof init?.body === "string"
        ? init.body
        : init?.body == null && input instanceof Request
          ? input
          : undefined;
    if (source === undefined) return inner(input, init);

    let body: unknown;
    try {
      // OpenRouter's HTTPClient hands us a Request. Read a clone so the
      // original remains usable and keeps its headers and abort signal.
      body = typeof source === "string" ? JSON.parse(source) : await source.clone().json();
    } catch {
      return inner(input, init);
    }
    if (!lowerRequestToolsForGemini(body)) return inner(input, init);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    // A caller-provided length describes the old body. Let fetch frame the new one.
    headers.delete("content-length");
    return inner(input, { ...init, headers, body: JSON.stringify(body) });
  };
