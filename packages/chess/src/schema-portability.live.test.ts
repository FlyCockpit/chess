import type { AgentModel } from "@cockpit-chess/agent-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fullChessToolList } from "./schema-portability.fixture";

const apiKey = process.env.MODEL_API_KEY;
const OPENROUTER = "https://openrouter.ai/api/v1";
const OPENAI = "openai/gpt-4.1-mini";
const CLAUDE = "anthropic/claude-haiku-4.5";
const GEMINI = "google/gemini-3.5-flash";

const cases = [
  ["openai-chat", OPENAI],
  ["openai-responses", OPENAI],
  ["anthropic", CLAUDE],
  ["openrouter", GEMINI],
  ["openai-chat", GEMINI],
  ["openai-responses", GEMINI],
] as const satisfies ReadonlyArray<readonly [AgentModel["provider"], string]>;

const MAX_OUTPUT_TOKENS = 2048;
const MAX_USD = 1;
const MAX_PRICE = { prompt: 5, completion: 30, request: 0 };
let reservedUsd = 0;

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!apiKey)("live OpenRouter tool-schema acceptance", () => {
  it.each(cases)(
    "%s → %s",
    async (provider, model) => {
      const { runAgentLoop } = await vi.importActual<typeof import("@cockpit-chess/agent-runtime")>(
        "@cockpit-chess/agent-runtime",
      );
      const fetchProvider = globalThis.fetch;
      const statuses: number[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
        const response = await fetchProvider(...args);
        statuses.push(response.status);
        return response;
      });
      let authorized = false;
      const unexpectedToolCall = vi.fn(() => {
        throw new Error("The live schema smoke test must never execute a tool");
      });
      const tools = await fullChessToolList();
      const toolNames = tools.map((tool) => tool.name);
      const result = await runAgentLoop({
        model: {
          provider,
          model,
          apiKey: apiKey ?? "",
          baseUrl: OPENROUTER,
          ...(provider === "anthropic" ? { anthropicAuth: "bearer" } : {}),
          authorizeRequest: async ({ body }) => {
            if (authorized) throw new Error("Only one provider request is allowed per live case");
            const request = JSON.parse(body);
            const advertised: Array<{ name?: string; function?: { name: string } }> = request.tools;
            expect(advertised.map((tool) => tool.function?.name ?? tool.name)).toEqual(toolNames);
            const outgoing = JSON.stringify({
              ...request,
              provider: { require_parameters: true, allow_fallbacks: false, max_price: MAX_PRICE },
            });
            // Bound the estimate with UTF-8 bytes plus framing and the route's price caps.
            const inputBound = Buffer.byteLength(outgoing, "utf8") + 1024;
            const requestUsd =
              (inputBound * MAX_PRICE.prompt + MAX_OUTPUT_TOKENS * MAX_PRICE.completion) /
              1_000_000;
            if (reservedUsd + requestUsd > MAX_USD) throw new Error("Live test spend cap reached");
            reservedUsd += requestUsd;
            authorized = true;
            return { body: outgoing };
          },
        },
        systemPrompt: "You are running a connectivity check. Reply OK. Do not call any tools.",
        messages: [{ id: "user", role: "user", parts: [{ type: "text", content: "Reply OK." }] }],
        tools: tools.map((tool) => ({ ...tool, execute: unexpectedToolCall })),
        // The smoke test budgets only tokens. Explicit cache storage is priced separately.
        cache: false,
        maxIterations: 1,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        timeoutMs: 60_000,
      }).catch((error: unknown) => {
        // Keep the HTTP status even if the runtime tried to retry and hit the one-send guard.
        if (statuses[0] !== undefined && statuses[0] >= 400) {
          throw new Error(`OpenRouter returned HTTP ${statuses[0]}`, { cause: error });
        }
        throw error;
      });
      expect(statuses).toEqual([200]);
      expect(result.stopReason).toBe("completed");
      expect(["stop", "end_turn", "stop_sequence", "completed"]).toContain(result.finishReason);
      const parts = result.messages
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.parts);
      expect(parts.map((part) => part.type)).not.toContain("tool-call");
      expect(
        parts.some(
          (part) => part.type === "text" && typeof part.content === "string" && part.content.trim(),
        ),
      ).toBe(true);
      expect(unexpectedToolCall).not.toHaveBeenCalled();
    },
    65_000,
  );
});
