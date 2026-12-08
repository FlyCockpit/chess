import type { AgentModel } from "@cockpit-chess/agent-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { fullChessToolList } from "./schema-portability.fixture";

const cases: Array<{ provider: AgentModel["provider"]; model: string; path: string }> = [
  { provider: "openrouter", model: "openai/gpt-4o", path: "chat/completions" },
  { provider: "openrouter", model: "~google/gemini-3-flash", path: "chat/completions" },
  { provider: "openai-chat", model: "openai/gpt-4o", path: "chat/completions" },
  { provider: "openai-chat", model: "google/gemini-3-flash", path: "chat/completions" },
  { provider: "openai-responses", model: "openai/gpt-4o", path: "responses" },
  { provider: "openai-responses", model: "google/gemini-3-flash", path: "responses" },
  // The model name deliberately looks like Gemini to prove the wire takes precedence.
  { provider: "anthropic", model: "gemini-lookalike", path: "messages" },
];

afterEach(() => vi.unstubAllGlobals());

it.each(cases)("advertises the full tool list over $provider for $model", async (testCase) => {
  const { runAgentLoop } = await vi.importActual<typeof import("@cockpit-chess/agent-runtime")>(
    "@cockpit-chess/agent-runtime",
  );
  const requests: Array<{ path: string; tools: unknown }> = [];
  vi.stubGlobal("fetch", async (...[input, init]: Parameters<typeof fetch>) => {
    const request = new Request(input, init);
    const body = await request.json();
    const tools =
      typeof body === "object" && body !== null && "tools" in body ? body.tools : undefined;
    requests.push({ path: new URL(request.url).pathname, tools });
    return new Response(JSON.stringify({ error: { code: 400, message: "wire fixture" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  });
  const { provider, model, path } = testCase;
  const tools = await fullChessToolList();
  await expect(
    runAgentLoop({
      model: { provider, model, apiKey: "fixture", baseUrl: "https://openrouter.ai/api/v1" },
      systemPrompt: "Chess tool schema fixture.",
      messages: [
        { id: "user", role: "user", parts: [{ type: "text", content: "White to move." }] },
      ],
      tools,
      maxIterations: 1,
      timeoutMs: 5000,
    }),
  ).rejects.toThrow();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.path).toBe(`/api/v1/${path}`);
  expect(requests[0]?.tools).toHaveLength(tools.length);
  expect(requests[0]?.tools).toMatchSnapshot();
});
