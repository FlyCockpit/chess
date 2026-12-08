import type { AgentLoopOptions, AgentLoopResult } from "@cockpit-chess/agent-runtime";
import { expect, vi } from "vitest";
import { createMatch } from "./index";
import { promptToolInputs } from "./prompts";
import { runMatch } from "./runner";

const { captureLoop } = vi.hoisted(() => ({
  captureLoop: vi.fn<(options: AgentLoopOptions) => Promise<AgentLoopResult>>(),
}));
vi.mock("@cockpit-chess/agent-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cockpit-chess/agent-runtime")>()),
  runAgentLoop: captureLoop,
}));

/** Collect the inventory from the real runner with every optional tool enabled. */
export async function fullChessToolList(): Promise<AgentLoopOptions["tools"]> {
  captureLoop.mockClear();
  captureLoop.mockImplementation(async ({ messages }) => ({
    stopReason: "completed",
    messages: [
      ...messages,
      {
        id: "fixture-reply",
        role: "assistant",
        parts: [{ type: "text", content: '{"move":"e2e4"}' }],
      },
    ],
    usage: { inputTokens: 0, outputTokens: 0 },
  }));
  const match = createMatch({
    white: { name: "Fixture", model: "fixture", protocol: "openai-chat" },
    black: { name: "Baseline", model: "random", protocol: "random" },
    rules: { legalMoves: "tool", engineEvaluation: "tool" },
  });
  await runMatch(match, {
    stopAfterTurn: true,
    credentials: { w: { apiKey: "fixture", inputMicrosPerMillion: 0, outputMicrosPerMillion: 0 } },
  });
  const options: AgentLoopOptions | undefined = captureLoop.mock.calls[0]?.[0];
  if (!options) throw new Error("The full-tool chess fixture did not reach the agent loop");
  expect(options.tools.map((tool) => tool.name)).toEqual(Object.keys(promptToolInputs));
  return options.tools;
}
