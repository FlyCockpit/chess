import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { isGeminiModel } from "./adapters";
import { runAgentLoop } from "./loop";
import {
  assertPortableToolSchema,
  lowerRequestToolsForGemini,
  lowerSchemaForGemini,
  withGeminiToolSchemas,
} from "./tool-schemas";
import { defineTool } from "./tools";
import type { AgentModel, ResultStore } from "./types";

const issuesOf = (name: string, schema: z.ZodType): string => {
  try {
    assertPortableToolSchema(name, schema);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

describe("assertPortableToolSchema — the canonical subset", () => {
  it("accepts the plain shapes every provider takes", () => {
    const schema = z.object({
      query: z.string().min(1).max(200).describe("What to search for"),
      kind: z.enum(["post", "page"]).optional(),
      limit: z.number().int().min(1).max(50).default(20),
      tags: z.array(z.string()).max(10).optional(),
      when: z.iso.datetime().optional(),
      owner: z.object({ id: z.string() }).optional(),
      page: z.union([z.string(), z.array(z.string())]).optional(),
    });
    expect(issuesOf("search_posts", schema)).toBe("");
    // A large bound on a non-integer number is a real bound, not a bare .int().
    expect(issuesOf("measure", z.object({ magnitude: z.number().max(1e18) }))).toBe("");
    // An argument-less tool is portable; lowering handles it per wire.
    expect(issuesOf("current_time", z.object({}))).toBe("");
  });

  it.each([
    ["a dotted name", "orders.find", z.object({}), "name: must match"],
    ["a leading digit", "2fa", z.object({}), "name: must match"],
    ["a 65-character name", `a${"b".repeat(64)}`, z.object({}), "name: must match"],
  ])("rejects %s", (_label, name, schema, expected) => {
    expect(issuesOf(name, schema)).toContain(expected);
  });

  it.each([
    ["z.literal (const)", z.object({ k: z.literal("a") }), "uses `const`"],
    [
      "z.discriminatedUnion (oneOf)",
      z.object({
        u: z.discriminatedUnion("t", [
          z.object({ t: z.enum(["a"]) }),
          z.object({ t: z.enum(["b"]) }),
        ]),
      }),
      "uses `oneOf`",
    ],
    ["a .nullable() type array", z.object({ n: z.string().nullable() }), "`type` is an array"],
    [
      "a z.union of scalars",
      z.object({ n: z.union([z.string(), z.number()]) }),
      "`type` is an array",
    ],
    ["z.record", z.object({ r: z.record(z.string(), z.string()) }), "uses `propertyNames`"],
    ["z.looseObject", z.looseObject({ a: z.string() }), "open object"],
    ["z.tuple", z.object({ t: z.tuple([z.string(), z.number()]) }), "z.tuple() is not portable"],
    ["z.any", z.object({ a: z.any() }), "has no type"],
    ["a numeric enum", z.object({ e: z.enum({ A: 1, B: 2 }) }), "non-string values"],
    ["a bare .int()", z.object({ i: z.number().int() }), "unbounded integer"],
    ["a z.null().optional() field", z.object({ v: z.null().optional() }), "z.null() field"],
    [
      "a constrained .nullable() (anyOf with null)",
      z.object({ n: z.string().min(1).nullable() }),
      "nullable field",
    ],
    ["a nullable enum", z.object({ n: z.enum(["a", "b"]).nullish() }), "nullable field"],
    ["a nested empty object", z.object({ options: z.object({}) }), "empty object"],
    ["a z.null() field", z.object({ nothing: z.null() }), "z.null() field"],
    ["a non-identifier property name", z.object({ "a-b": z.string() }), "property name must match"],
    [
      "a root union (Anthropic drops it)",
      z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]),
      "the root must be a plain z.object()",
    ],
  ])("rejects %s", (_label, schema, expected) => {
    expect(issuesOf("bad_tool", schema)).toContain(expected);
  });

  it("rejects recursion ($ref / definitions)", () => {
    const node: z.ZodType = z.lazy(() => z.object({ kids: z.array(node) }));
    const message = issuesOf("tree", z.object({ root: node }));
    expect(message).toContain("uses `$ref`");
    expect(message).toContain("uses `definitions`");
  });

  it("names the tool, lists every problem, and points at the doc", () => {
    const message = issuesOf("bad_tool", z.object({ a: z.literal("x"), b: z.number().int() }));
    expect(message).toMatch(/^Tool "bad_tool" is not portable/);
    expect(message).toContain("input.a: uses `const`");
    expect(message).toContain("input.b: unbounded integer");
    expect(message).toContain("docs/chess-prompts.md § Portable tool schemas");
  });

  it("is enforced by defineTool at definition time", () => {
    expect(() =>
      defineTool({
        name: "bad_tool",
        description: "x",
        inputSchema: z.object({ n: z.string().nullable() }),
        execute: () => null,
      }),
    ).toThrow(/not portable/);
  });
});

const model = (overrides: Partial<AgentModel>): AgentModel => ({
  provider: "openai-chat",
  model: "gpt-5.1",
  apiKey: "k",
  ...overrides,
});

describe("isGeminiModel — provider plus gateway hint", () => {
  it.each([
    [model({ provider: "openrouter", model: "google/gemini-3-flash" }), true],
    [model({ provider: "openrouter", model: "google/gemma-4-27b-it" }), true],
    [model({ provider: "openrouter", model: "openai/gpt-5.1" }), false],
    [model({ provider: "openrouter", model: "anthropic/claude-sonnet-5.5" }), false],
    [model({ model: "gemini-3-pro" }), true],
    [model({ model: "vertex_ai/gemini-3-pro", baseUrl: "https://litellm.internal/v1" }), true],
    [
      model({ model: "fast", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/" }),
      true,
    ],
    [model({ model: "fast", baseUrl: "https://us-central1-aiplatform.googleapis.com/v1/x" }), true],
    [model({ model: "gpt-5.1" }), false],
    [model({ model: "llama-4", baseUrl: "not a url" }), false],
    [model({ provider: "openai-responses", model: "google/gemini-3-flash" }), true],
    // Anthropic's wire never reaches Gemini, whatever the model is called.
    [model({ provider: "anthropic", model: "gemini-lookalike" }), false],
  ])("%o → %s", (target, expected) => {
    expect(isGeminiModel(target)).toBe(expected);
  });
});

describe("lowerSchemaForGemini", () => {
  it("pushes nullability down to the typed branches of nested unions", () => {
    const nested = { anyOf: [{ type: "string" }, { type: "integer" }] };
    const lowered = {
      anyOf: [
        { type: "string", nullable: true },
        { type: "integer", nullable: true },
      ],
    };
    expect(lowerSchemaForGemini({ anyOf: [nested, { type: "null" }] })).toEqual(lowered);
    expect(
      lowerSchemaForGemini({ anyOf: [nested, { type: "boolean" }, { type: "null" }] }),
    ).toEqual({
      anyOf: [lowered, { type: "boolean", nullable: true }],
    });
  });

  it("re-spells TanStack's strict widening without changing the shape", () => {
    const strict = {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        offset: { type: ["integer", "null"], minimum: 0, maximum: 1_000_000_000 },
      },
      required: ["id", "offset"],
      additionalProperties: false,
    };
    expect(lowerSchemaForGemini(strict)).toEqual({
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        offset: { type: "integer", nullable: true, minimum: 0, maximum: 1_000_000_000 },
      },
      required: ["id", "offset"],
    });
    // Never mutates the adapter's copy.
    expect(strict.additionalProperties).toBe(false);
  });

  it("spells every JSON Schema null as nullable: true", () => {
    expect(
      lowerSchemaForGemini({
        type: "object",
        properties: {
          // TanStack's widening of an optional z.enum: null in BOTH type and enum.
          kind: { type: ["string", "null"], enum: ["a", "b", null] },
          // ...of an optional anyOf, and of a constrained .nullable().
          name: { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }], description: "d" },
          pick: { anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] },
          // A third-party type array with null and two real types.
          both: { type: ["string", "number", "null"] },
          // Only null left: still a single type, never an empty anyOf.
          none: { type: ["null"] },
          noneOf: { anyOf: [{ type: "null" }] },
        },
      }),
    ).toEqual({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["a", "b"], nullable: true },
        name: { type: "string", minLength: 1, nullable: true, description: "d" },
        pick: {
          anyOf: [
            { type: "string", nullable: true },
            { type: "integer", nullable: true },
          ],
        },
        both: {
          anyOf: [
            { type: "string", nullable: true },
            { type: "number", nullable: true },
          ],
        },
        none: { type: "null", nullable: true },
        noneOf: { type: "null" },
      },
    });
  });

  it("keeps only Gemini's own Schema fields", () => {
    expect(
      lowerSchemaForGemini({
        type: "object",
        title: "Args",
        properties: {
          n: { type: "number", exclusiveMinimum: 0, multipleOf: 5, maximum: 100 },
          s: { type: "string", contentEncoding: "base64", maxLength: 10, examples: ["a"] },
        },
        required: ["n"],
        $comment: "x",
      }),
    ).toEqual({
      type: "object",
      title: "Args",
      properties: { n: { type: "number", maximum: 100 }, s: { type: "string", maxLength: 10 } },
      required: ["n"],
    });
  });

  it("lowers the shapes a third-party (MCP) schema may carry", () => {
    expect(
      lowerSchemaForGemini({
        type: "object",
        $schema: "https://json-schema.org/draft/2020-12/schema",
        properties: {
          mode: { type: "string", const: "fast" },
          either: { type: ["string", "number"], description: "x" },
          pick: { oneOf: [{ type: "string" }, { type: "integer" }], description: "y" },
          url: { type: "string", format: "uri" },
          at: { type: "string", format: "date-time" },
          map: { type: "object", additionalProperties: { type: "string" } },
          leaf: { type: "string", properties: {}, required: [] },
        },
        patternProperties: { "^x-": { type: "string" } },
      }),
    ).toEqual({
      type: "object",
      properties: {
        mode: { type: "string", enum: ["fast"] },
        either: { anyOf: [{ type: "string" }, { type: "number" }], description: "x" },
        pick: { anyOf: [{ type: "string" }, { type: "integer" }], description: "y" },
        url: { type: "string" },
        at: { type: "string", format: "date-time" },
        map: { type: "object" },
        leaf: { type: "string" },
      },
    });
  });
});

describe("lowerRequestToolsForGemini — both wire shapes", () => {
  it("lowers Chat Completions tools and drops an argument-less tool's parameters", () => {
    const body = {
      tools: [
        {
          type: "function",
          function: {
            name: "current_time",
            parameters: {
              type: "object",
              properties: {},
              required: [],
              additionalProperties: false,
            },
            strict: true,
          },
        },
        {
          type: "function",
          function: {
            name: "pick",
            parameters: {
              type: "object",
              properties: { n: { type: ["integer", "null"], minimum: 0, maximum: 9 } },
              required: ["n"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      ],
    };
    expect(lowerRequestToolsForGemini(body)).toBe(true);
    expect(body.tools[0]?.function).toEqual({ name: "current_time" });
    expect(body.tools[1]?.function).toEqual({
      name: "pick",
      parameters: {
        type: "object",
        properties: { n: { type: "integer", nullable: true, minimum: 0, maximum: 9 } },
        required: ["n"],
      },
    });
  });

  it.each([
    ["empty", { parameters: { type: "object", properties: {}, additionalProperties: false } }],
    ["null", { parameters: null }],
    ["missing", {}],
  ])("sends an empty object schema for a Responses tool with %s parameters", (_, input) => {
    const tool = { type: "function", name: "current_time", strict: true, ...input };
    expect(lowerRequestToolsForGemini({ tools: [tool] })).toBe(true);
    expect(tool).toEqual({
      type: "function",
      name: "current_time",
      parameters: { type: "object", properties: {} },
      strict: false,
    });
  });

  it("leaves a body without tools alone", () => {
    expect(lowerRequestToolsForGemini({ messages: [] })).toBe(false);
    expect(lowerRequestToolsForGemini("nope")).toBe(false);
  });
});

describe("withGeminiToolSchemas", () => {
  it("rewrites only a JSON body that carries tools", async () => {
    const inner = vi.fn<typeof fetch>(async () => new Response("{}"));
    const wrapped = withGeminiToolSchemas(inner);
    await wrapped("https://gw/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        tools: [{ type: "function", function: { name: "t", parameters: {}, strict: true } }],
      }),
    });
    const sent = JSON.parse(String(inner.mock.calls[0]?.[1]?.body));
    expect(sent.tools[0].function).toEqual({ name: "t", parameters: {} });

    const plain = { method: "POST", body: JSON.stringify({ messages: [] }) };
    await wrapped("https://gw", plain);
    expect(inner.mock.calls[1]?.[1]).toBe(plain);
    await wrapped("https://gw", { method: "POST", body: "not json" });
    expect(inner.mock.calls[2]?.[1]?.body).toBe("not json");
  });

  it("rewrites a Request body while preserving its headers and signal", async () => {
    const controller = new AbortController();
    const original = JSON.stringify({
      tools: [
        {
          type: "function",
          function: { name: "board", parameters: { type: "object", properties: {} } },
        },
      ],
    });
    const request = new Request("https://gw/v1/chat/completions", {
      method: "POST",
      headers: { "content-length": String(original.length), "x-session-id": "fixture" },
      body: original,
      signal: controller.signal,
    });
    const inner = vi.fn<typeof fetch>(async (input, init) => {
      const outgoing = new Request(input, init);
      expect(outgoing.method).toBe("POST");
      expect(outgoing.headers.get("x-session-id")).toBe("fixture");
      expect(outgoing.headers.has("content-length")).toBe(false);
      expect(await outgoing.json()).toEqual({
        tools: [{ type: "function", function: { name: "board" } }],
      });
      controller.abort();
      expect(outgoing.signal.aborted).toBe(true);
      return new Response("{}");
    });
    await withGeminiToolSchemas(inner)(request);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(await request.text()).toBe(original);
  });

  it("never retries a synchronous refusal from the inner fetch", async () => {
    const inner = vi.fn<typeof fetch>(() => {
      throw new Error("dispatch refused");
    });
    await expect(withGeminiToolSchemas(inner)("https://gw")).rejects.toThrow("dispatch refused");
    expect(inner).toHaveBeenCalledTimes(1);
  });
});

// ── End to end: the Gemini wire still un-widens the model's nulls ────────────

const sse = (chunks: unknown[]): Response =>
  new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

const completionChunk = (delta: unknown, finishReason: string | null) => ({
  id: "c1",
  object: "chat.completion.chunk",
  created: 0,
  model: "gemini-3-flash",
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});

describe("Gemini over Chat Completions — null-undo still makes args pass Zod", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends lowered schemas and runs retrieve_tool_result with the nulls removed", async () => {
    const bodies: Array<{ tools?: Array<{ function: Record<string, unknown> }> }> = [];
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        bodies.push(JSON.parse(await new Request(input, init).text()));
        call += 1;
        if (call === 1) {
          return sse([
            completionChunk(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "retrieve_tool_result",
                      // Exactly what a model sends for "optional" fields on a
                      // required-but-nullable wire schema.
                      arguments: '{"id":"abc123","offset":null,"limit":null}',
                    },
                  },
                ],
              },
              null,
            ),
            completionChunk({}, "tool_calls"),
          ]);
        }
        return sse([
          completionChunk({ role: "assistant", content: "done" }, null),
          completionChunk({}, "stop"),
        ]);
      }),
    );
    const get = vi.fn<ResultStore["get"]>(async (_id, offset) => ({
      slice: "body",
      offset,
      total: 4,
      untrusted: false,
      hasMore: false,
    }));

    const result = await runAgentLoop({
      model: {
        provider: "openai-chat",
        model: "gemini-3-flash",
        apiKey: "k",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
      },
      systemPrompt: "s",
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", content: "hi" }] }],
      tools: [],
      resultStore: { put: async () => {}, get },
      maxIterations: 2,
    });

    expect(result.stopReason).toBe("completed");
    // Zod accepted the call: the nulls were removed, so the defaults applied.
    expect(get).toHaveBeenCalledWith("abc123", 0, 16_000);

    const retrieve = bodies[0]?.tools?.find(
      (tool) => tool.function.name === "retrieve_tool_result",
    );
    expect(retrieve?.function).not.toHaveProperty("strict");
    expect(JSON.stringify(retrieve)).not.toContain("additionalProperties");
    expect(JSON.stringify(retrieve)).not.toContain('["integer","null"]');
    expect(retrieve?.function.parameters).toMatchObject({
      properties: {
        offset: { type: "integer", nullable: true, minimum: 0, maximum: 1_000_000_000 },
      },
    });
  });
});

describe("every portable shape reaches Gemini in Gemini's dialect", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Everything the lint accepts, in the forms TanStack's strict widening then rewrites.
  const broadTool = defineTool({
    name: "broad_tool",
    description: "x",
    inputSchema: z.object({
      query: z.string().min(1).max(200).describe("q"),
      kind: z.enum(["post", "page"]).optional(),
      score: z.number().positive().multipleOf(5).max(100).optional(),
      limit: z.number().int().min(1).max(50).default(20),
      link: z.url().optional(),
      tags: z.array(z.string().max(20)).max(10).optional(),
      owner: z.object({ id: z.string(), role: z.enum(["a", "b"]).optional() }).optional(),
      page: z.union([z.string(), z.array(z.string())]).optional(),
      at: z.iso.datetime().optional(),
    }),
    execute: () => null,
  });

  it.each([
    ["openai-chat", "gemini-3-flash"],
    ["openai-responses", "gemini-3-flash"],
    ["openrouter", "google/gemini-3-flash"],
  ] as const)("%s %s", async (provider, id) => {
    type WireTool = { parameters?: unknown; function?: { parameters?: unknown } };
    let body: { tools?: WireTool[] } | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        body = JSON.parse(await new Request(input, init).text());
        return new Response('{"error":{"message":"captured"}}', { status: 400 });
      }),
    );
    await runAgentLoop({
      model: { provider, model: id, apiKey: "k" },
      systemPrompt: "s",
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", content: "hi" }] }],
      tools: [broadTool],
      cache: false,
      maxIterations: 1,
    }).catch(() => undefined);

    const tool = body?.tools?.[0];
    const parameters = tool?.function?.parameters ?? tool?.parameters;
    expect(parameters).toBeDefined();
    const allowed = new Set([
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
    const visit = (node: unknown, path: string): void => {
      if (typeof node !== "object" || node === null) return;
      const schema = node as Record<string, unknown>;
      for (const key of Object.keys(schema)) {
        expect(allowed.has(key), `${path}.${key}`).toBe(true);
      }
      expect(Array.isArray(schema.type), `${path}.type`).toBe(false);
      expect(schema.type, `${path}.type`).not.toBe("null");
      if (Array.isArray(schema.enum)) expect(schema.enum, path).not.toContain(null);
      for (const [name, child] of Object.entries((schema.properties ?? {}) as object)) {
        visit(child, `${path}.${name}`);
      }
      if (schema.items) visit(schema.items, `${path}[]`);
      if (Array.isArray(schema.anyOf)) {
        schema.anyOf.forEach((variant, index) => {
          visit(variant, `${path}.anyOf[${index}]`);
        });
      }
    };
    visit(parameters, "parameters");
  });
});
