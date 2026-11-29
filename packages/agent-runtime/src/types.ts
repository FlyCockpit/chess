import type { z } from "zod";

import type { LoopGuardMessages } from "./loop-guard";

export type AgentMessagePart =
  | { type: "text"; content: string; metadata?: unknown }
  | {
      type: "tool-call";
      id: string;
      name: string;
      arguments: string;
      state: string;
      output?: unknown;
    }
  | { type: "tool-result"; toolCallId: string; content: string; state: string; error?: string }
  | { type: "thinking"; content: string }
  | { type: string; [key: string]: unknown };

export interface AgentMessage {
  id: string;
  role: "system" | "user" | "assistant";
  parts: AgentMessagePart[];
  createdAt?: string;
  /**
   * TanStack AI message metadata, carried verbatim. Since 1.0 the stream processor
   * records replay-critical facts here (`metadata.tanstack.source` — the provider/api/
   * model that wrote the turn, `finishReason`, `stopReason: "error" | "aborted"`), and
   * the adapters read them when the history is sent again: a failed or foreign turn is
   * replayed differently. Dropping it between dispatches would silently change replay.
   */
  metadata?: Record<string, unknown>;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  /** Cached (read) input tokens the provider billed at the cache-hit rate, when reported. */
  cachedInputTokens?: number;
  /** Input tokens written to a new cache entry, when the provider reports it separately. */
  cacheCreationInputTokens?: number;
  /** Configured model targeted by this successful dispatch (may be a fallback). */
  model?: string;
  /**
   * Response-reported model identity. Per-dispatch `onUsage` only; absent means
   * unknown, even when `model` names the configured request or fallback.
   */
  reportedModel?: string;
  /** Response-reported serving provider, when exposed; never the wire adapter name. */
  reportedProvider?: string;
  /**
   * Set when at least one dispatch ended without the provider reporting token counts
   * (or was cut off by an abort/deadline before it could). The counts above are then a
   * LOWER BOUND, not the bill: missing usage is unknown, never 0.
   */
  usageIncomplete?: true;
}

export interface StreamEvent {
  type: "chunk" | "message" | "status";
  seq: number;
  data: unknown;
}

export interface AgentModel {
  /** Explicit provider wire protocols. */
  provider: "openrouter" | "openai-chat" | "openai-responses" | "anthropic";
  model: string;
  apiKey: string;
  baseUrl?: string;
  /** Anthropic-compatible gateways may require Bearer instead of x-api-key. */
  anthropicAuth?: "api-key" | "bearer";
  /**
   * Extra request headers on every call, e.g. OpenRouter app attribution
   * (`HTTP-Referer`, `X-OpenRouter-Title`). Never credentials: the key goes in `apiKey`.
   */
  headers?: Record<string, string>;
  /**
   * Called synchronously right before every HTTP request to the provider (retries and
   * fallbacks included); throwing refuses the request, so nothing is sent. Hosted runs
   * use it to stop at once when the key they hold may no longer be used.
   */
  beforeDispatch?: () => void;
  /** OpenRouter provider routing policy; does not alter cache prefixes or affinity. */
  dataCollection?: "deny";
  /**
   * Awaited at the actual HTTP boundary on every attempt, after cache transforms.
   * Resolve only after the request's conservative spending bound is durably held.
   * The optional body replacement permits locally pinned routing/privacy settings;
   * the authorization must cover that returned body. URL, headers and credentials
   * are never replaceable here. Throws refuse the request; redirects are disabled.
   * `beforeSend` revalidates a persisted authorization's expiry synchronously at
   * the wire boundary; failure retains the conservative reservation but sends nothing.
   * `onUsage` settles this HTTP attempt from terminal provider-reported usage. It
   * is awaited before terminal response bytes reach the SDK; failure fails the stream.
   * Missing, malformed, aborted or failed responses leave the full bound held.
   * `beforeDispatch` and the abort signal are rechecked after this hook completes.
   */
  authorizeRequest?: (request: {
    url: string;
    method: string;
    body: string;
    signal: AbortSignal;
  }) => Promise<
    | undefined
    | {
        body: string;
        beforeSend?: () => void;
        onUsage?: (usage: unknown) => Promise<void>;
      }
  >;
  /**
   * Durable per-request admission, including every transport retry/fallback.
   * The guard may pass `dispatch` a signal (a response-header deadline); the
   * request is aborted when it fires, in addition to the request's own signal.
   */
  dispatchGuard?: (dispatch: (signal?: AbortSignal) => Promise<Response>) => Promise<Response>;
}

export interface AgentTool<TSchema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  inputSchema: TSchema;
  maxResultChars: number;
  /**
   * When true, the tool's result is untrusted source material (e.g. fetched web
   * content). If the result overflows into the {@link ResultStore}, every slice
   * returned by `retrieve_tool_result` is re-wrapped with the untrusted-content
   * markers so the prompt-injection defense is never bypassed.
   */
  untrusted?: boolean;
  /**
   * Run the tool.
   *
   * `signal` is the run's abort signal — it fires when the wall-clock deadline
   * elapses or the caller cancels. Forward it to `fetch`, a driver, or a child
   * process so long work actually stops; the loop abandons the call at that
   * moment either way (see `executeToolWithAbort`), and an abandoned tool's
   * eventual result is discarded, never written back into the conversation.
   */
  execute: (input: z.output<TSchema>, signal: AbortSignal) => Promise<unknown> | unknown;
}

/** A full tool-result body plus whether it must be treated as untrusted data. */
export interface StoredResult {
  body: string;
  untrusted: boolean;
}

/** A bounded, clamped window into a {@link StoredResult}. */
export interface ResultSlice {
  /** The clamped `[offset, offset + returned)` slice of the stored body. */
  slice: string;
  /** Actual start offset after clamping to `[0, total]`. */
  offset: number;
  /** Total length of the stored body in characters. */
  total: number;
  /** Whether the stored entry is untrusted (drives re-wrapping on retrieve). */
  untrusted: boolean;
  /** True when the returned slice does not reach the end of the body. */
  hasMore: boolean;
}

/**
 * Transient store for tool-result bodies that overflow a tool's `maxResultChars`.
 * The runtime depends only on this interface; the worker injects a Redis-backed
 * implementation keyed/namespaced per run or session. Implementations own their
 * own TTL and key namespacing.
 */
export interface ResultStore {
  /** Store the full body under an opaque, caller-provided (content-hash) id. */
  put(id: string, entry: StoredResult): Promise<void>;
  /**
   * Return a clamped window of the stored body, or `null` when the id is unknown
   * or expired. `offset`/`limit` are clamped, never rejected.
   */
  get(id: string, offset: number, limit: number): Promise<ResultSlice | null>;
}

/**
 * What `onBeforeDispatch` may return. `undefined` means "carry on"; `{ veto }`
 * stops the loop cleanly; `{ maxOutputTokens }` carries on with that output ceiling
 * for this dispatch only (every model candidate), in place of the loop's
 * `maxOutputTokens`. Not exported: consumers satisfy it structurally, and an
 * exported-but-unreferenced type is what `pnpm knip` flags.
 */
type BeforeDispatchResult = { veto: { reason: string } } | { maxOutputTokens: number } | undefined;

export interface AgentLoopOptions {
  model: AgentModel;
  /**
   * Ordered backup models tried after the primary exhausts per-model retries on a
   * transient failure. Cap is primary + 3 (see MAX_FAILOVER_CANDIDATES). Same
   * provider/adapter path as the primary — not cross-provider.
   */
  fallbackModels?: AgentModel[];
  systemPrompt: string;
  messages: AgentMessage[];
  tools: AgentTool[];
  /**
   * Max model dispatches. `null` means unlimited — in that case the wall-clock
   * deadline (and the loop guard) are the only termination backstops, so callers
   * that pass `null` should pass a `timeoutMs`/`deadlineAt` too.
   */
  maxIterations: number | null;
  /**
   * Ceiling on tokens the model may emit per turn, forwarded to the provider.
   * Defaults to {@link DEFAULT_MAX_OUTPUT_TOKENS}; pass `null` to fall back to the
   * provider default (not recommended — see the constant's comment).
   */
  maxOutputTokens?: number | null;
  /**
   * Wall-clock budget for the whole loop in ms, measured from loop start.
   * `undefined`/`null` = no timeout. On expiry the loop aborts its in-flight
   * dispatch and resolves with `stopReason: "timeout"`.
   */
  timeoutMs?: number | null;
  /**
   * Absolute epoch-ms deadline, for a budget shared across several loops (e.g. one
   * per-run deadline enforced by every node). When both this and `timeoutMs` are
   * set, the earlier one wins. `undefined`/`null` = no deadline.
   */
  deadlineAt?: number | null;
  /**
   * Stable identifier for this request's cacheable prefix (system prompt + tool schemas).
   * Forwarded to providers with an explicit prefix-cache key (OpenAI-compatible
   * `prompt_cache_key`). Callers derive it deterministically — e.g. `${runId}:${stepName}`
   * for a multi-step run — so sibling requests share a key.
   */
  cacheKey?: string;
  /** Prompt caching is enabled by default; pass `false` as a debug off-switch. */
  cache?: boolean;
  /**
   * Optional transient store for tool results that overflow `maxResultChars`.
   * When present, an oversized result is stored verbatim and replaced with a
   * bounded head + marker, and `retrieve_tool_result` is auto-registered so the
   * agent can page the tail. When absent, results are hard-truncated as before.
   */
  resultStore?: ResultStore;
  abortSignal?: AbortSignal;
  /**
   * Max consecutive identical tool executions (same name + canonicalized args)
   * before the loop guard synthesizes an error result instead of re-running the
   * tool. Default 2 (the third back-to-back identical call is blocked).
   */
  loopGuardThreshold?: number;
  /** Pinned error-message builders; guard detection and execution limits stay unchanged. */
  loopGuardMessages?: LoopGuardMessages;
  /**
   * Invoked before each harness iteration, including the first. Transport
   * retries within an iteration do not re-enter this hook: budget reservations
   * must cover the configured retry/failover allowance. May mutate tool-result body text in place
   * (pairing invariant). Returning `{ veto }` stops the loop cleanly.
   *
   * A hook that has nothing to say must return `undefined` explicitly rather
   * than falling off the end — the return type is deliberately not `void`, so
   * that `{ veto }` can share the union without it.
   */
  onBeforeDispatch?: (ctx: {
    messages: AgentMessage[];
    iteration: number;
    lastDispatchAt: number | null;
  }) => BeforeDispatchResult | Promise<BeforeDispatchResult>;
  /** Context prune configuration (cache-cold / token-threshold offload). */
  prune?: {
    enabled?: boolean;
    cacheTtlMs?: number;
    tokenThreshold?: number;
  };
  onPruneStats?: (stats: {
    prunedBodies: number;
    prunedChars: number;
    elidedDuplicates: number;
    skippedStoreFailures: number;
    ran: boolean;
    reason: string;
  }) => void | Promise<void>;
  onMessagesChange?: (messages: AgentMessage[]) => void | Promise<void>;
  /**
   * Notified once for every message that becomes part of the conversation — the
   * seed messages, then each completed assistant turn and each tool-result message —
   * in append order, as it happens. This is the observability seam: the caller can
   * persist/publish a turn while the loop is still running instead of waiting for
   * {@link AgentLoopResult}.
   *
   * SEQ INVARIANT: `seq` is a 0-based running counter over turns **in the order they
   * were appended**, never an index into the current message array. The pre-dispatch
   * prune pass rewrites message bodies in place and the stream processor hands back a
   * freshly built array on every dispatch, so a positional scheme would silently
   * renumber history. Messages are tracked by identity, so each is announced exactly
   * once no matter how often the array is rebuilt.
   *
   * DELIVERY: fired only after a dispatch has completed successfully, so a mid-stream
   * failure that the retry/failover adapter swallows never leaks partial assistant
   * text through this hook. Awaited in order — a slow hook backpressures the loop
   * rather than reordering turns.
   *
   * FAILURE: a throwing or rejecting hook is caught and logged, never propagated.
   * Observability must not be able to fail an agent run.
   */
  onTurn?: (turn: {
    seq: number;
    /** `"system" | "user" | "assistant"`, or `"tool"` for a pure tool-result message. */
    role: string;
    message: AgentMessage;
  }) => void | Promise<void>;
  onChunk?: (chunk: unknown) => void | Promise<void>;
  onUsage?: (usage: AgentUsage) => void | Promise<void>;
  /**
   * Awaited after each successfully received dispatch, including replies without
   * token usage. Only response-reported identities are supplied; absent is unknown.
   * Failed or aborted dispatches do not invoke it.
   */
  onReply?: (
    identity: Pick<AgentUsage, "reportedModel" | "reportedProvider">,
  ) => void | Promise<void>;
}

/**
 * Why the loop stopped. Exhaustive — callers must handle every member.
 *
 * - `completed` — the model finished its turn naturally. The only clean success.
 * - `max-iterations` — the iteration budget ran out mid-work. Incomplete.
 * - `output-truncated` — the model's output hit the token ceiling, so its final
 *   message (very plausibly a long tool call) was cut off. Incomplete, and the work
 *   it was describing may have been silently dropped. Never treat as success.
 * - `timeout` — the wall-clock deadline elapsed. Incomplete.
 * - `aborted` — the caller's `abortSignal` fired (run cancelled).
 * - `vetoed` — `onBeforeDispatch` stopped the loop (budget, run no longer active).
 */
export type AgentStopReason =
  | "completed"
  | "max-iterations"
  | "output-truncated"
  | "timeout"
  | "aborted"
  | "vetoed";

export interface AgentLoopResult {
  messages: AgentMessage[];
  usage: AgentUsage;
  stopReason: AgentStopReason;
  /** Present when stopReason is "vetoed". */
  vetoReason?: string;
  /**
   * Raw provider finish reason for the final turn, when one was reported. Present for
   * diagnostics on any completed dispatch; most useful alongside `"output-truncated"`,
   * where it records the exact spelling the provider used (`length`, `MAX_TOKENS`, …).
   */
  finishReason?: string;
}
