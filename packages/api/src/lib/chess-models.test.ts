import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATALOG_TTL_MS,
  getBillingModelCatalog,
  getCachedModelCatalog,
  getModelCatalog,
  openRouterModelsUrl,
  parseCatalog,
  resetModelCatalogCache,
} from "./chess-models";

const { env } = vi.hoisted(() => ({ env: { OPENROUTER_ORIGIN: "https://openrouter.test" } }));
vi.mock("@cockpit-chess/env/shared", () => ({ env }));

const body = {
  data: [
    {
      id: "openai/gpt-4.1-nano",
      name: "OpenAI: GPT-4.1 Nano",
      context_length: 1047576,
      architecture: { output_modalities: ["text"] },
      pricing: { prompt: "0.0000001", completion: "0.0000004" },
      supported_parameters: ["tools", "temperature"],
      top_provider: { max_completion_tokens: 32768 },
    },
    {
      id: "anthropic/claude-haiku-4.5",
      name: "Anthropic: Claude Haiku 4.5",
      context_length: 200000,
      pricing: { prompt: "0.000001", completion: "0.000005" },
      supported_parameters: ["tools"],
    },
    // Variable pricing ("-1") and image-only output cannot run a priced match.
    { id: "openrouter/auto", name: "Auto Router", pricing: { prompt: "-1", completion: "-1" } },
    {
      id: "acme/image-only",
      architecture: { output_modalities: ["image"] },
      pricing: { prompt: "0", completion: "0" },
    },
    { id: "meta/llama-free", pricing: { prompt: "0", completion: "0" } },
    { name: "missing id" },
  ],
};
const ok = () => new Response(JSON.stringify(body), { status: 200 });

describe("parseCatalog", () => {
  it("keeps runnable models with prices, provider, tools and the derived protocol", () => {
    const models = parseCatalog(body);
    expect(models.map((model) => model.id)).toEqual([
      "anthropic/claude-haiku-4.5",
      "meta/llama-free",
      "openai/gpt-4.1-nano",
    ]);
    expect(models[2]).toEqual({
      id: "openai/gpt-4.1-nano",
      name: "GPT-4.1 Nano",
      provider: "OpenAI",
      contextLength: 1047576,
      maxOutputTokens: 32768,
      promptPerMillion: 0.1,
      completionPerMillion: 0.4,
      tools: true,
      protocol: "openai-chat",
    });
    expect(models[0]?.protocol).toBe("anthropic");
    // Not listed: the runner falls back to its own default.
    expect(models[0]?.maxOutputTokens).toBeNull();
    expect(models[1]).toMatchObject({ name: "meta/llama-free", provider: "meta", tools: false });
  });
  it("tolerates a malformed body", () => {
    expect(parseCatalog(null)).toEqual([]);
    expect(parseCatalog({ data: "nope" })).toEqual([]);
  });
});

describe("getModelCatalog", () => {
  beforeEach(() => resetModelCatalogCache());
  it("offers a passive cold, fresh or stale snapshot without dispatching or retrying", async () => {
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No network"));
    try {
      expect(getCachedModelCatalog()).toBeNull();
      const first = await getModelCatalog(Date.now(), async () => ok());
      expect(getCachedModelCatalog()).toBe(first);
      const failing = vi.fn(async () => new Response("down", { status: 503 }));
      const stale = await getModelCatalog(Date.now() + CATALOG_TTL_MS + 1, failing);
      expect(getCachedModelCatalog()).toBe(stale);
      expect(stale.stale).toBe(true);
      expect(failing).toHaveBeenCalledOnce();
      expect(network).not.toHaveBeenCalled();
      resetModelCatalogCache();
      expect(getCachedModelCatalog()).toBeNull();
    } finally {
      network.mockRestore();
    }
  });
  it("fetches once without credentials and serves the cache within the TTL", async () => {
    const fetcher = vi.fn(async () => ok());
    const first = await getModelCatalog(Date.now(), fetcher);
    await getModelCatalog(Date.now(), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://openrouter.test/api/v1/models");
    expect(url).toBe(openRouterModelsUrl());
    expect(JSON.stringify(init.headers)).not.toMatch(/authorization/i);
    expect(first.models).toHaveLength(3);
  });
  it("coalesces concurrent refreshes", async () => {
    const fetcher = vi.fn(async () => ok());
    await Promise.all([getModelCatalog(0, fetcher), getModelCatalog(0, fetcher)]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("serves the stale copy when a refresh fails, and throws with no copy", async () => {
    const failing = vi.fn(async () => new Response("down", { status: 503 }));
    await expect(getModelCatalog(Date.now(), failing)).rejects.toThrow(/503/);
    await getModelCatalog(
      Date.now(),
      vi.fn(async () => ok()),
    );
    const fresh = await getModelCatalog(Date.now());
    expect(fresh.stale).toBe(false);
    const stale = await getModelCatalog(Date.now() + CATALOG_TTL_MS + 1, failing);
    expect(stale.models).toHaveLength(3);
    expect(stale.stale).toBe(true);
    // A retry goes upstream again (no pause) and keeps saying stale while it fails.
    const calls = failing.mock.calls.length;
    expect((await getModelCatalog(Date.now(), failing)).stale).toBe(true);
    expect(failing.mock.calls.length).toBe(calls + 1);
    // A later successful refresh clears the flag.
    const recovered = await getModelCatalog(
      Date.now() + CATALOG_TTL_MS * 2,
      vi.fn(async () => ok()),
    );
    expect(recovered.stale).toBe(false);
  });
});

describe("getBillingModelCatalog", () => {
  beforeEach(() => {
    resetModelCatalogCache();
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => vi.useRealTimers());
  const priced = (prompt: string, completion: string) => async () =>
    Response.json({ data: [{ id: "vendor/model", pricing: { prompt, completion } }] });

  it("prices from the shared cached copy, rounding per-token quotes up, never down", async () => {
    const fetcher = vi.fn(priced("0.0000001000004", "0.000002"));
    const first = await getBillingModelCatalog([], Date.now(), fetcher);
    // The display price rounds to 1e-6 per million (0.1); billing keeps the fraction.
    expect(first.models.get("vendor/model")?.promptPerMillion).toBe(0.1);
    expect(first.rates.get("vendor/model")).toEqual({
      inputMicrosPerMillion: 100001,
      outputMicrosPerMillion: 2_000_000,
    });
    await getBillingModelCatalog([], Date.now(), fetcher);
    await getModelCatalog(Date.now(), fetcher);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("refuses the stale copy a failed refresh keeps for the picker", async () => {
    await getBillingModelCatalog([], Date.now(), priced("0.000001", "0.000002"));
    const failing = vi.fn(async () => new Response("down", { status: 503 }));
    const later = Date.now() + CATALOG_TTL_MS + 1;
    vi.setSystemTime(later);
    await expect(getBillingModelCatalog([], later, failing)).rejects.toThrow(/stale/);
    // The picker still gets it, marked stale.
    expect((await getModelCatalog(later, failing)).stale).toBe(true);
    // A successful refresh prices runs again.
    const recovered = await getBillingModelCatalog([], later, priced("0.000003", "0.000004"));
    expect(recovered.rates.get("vendor/model")?.inputMicrosPerMillion).toBe(3_000_000);
  });

  it("refetches once, coalesced, when a run needs a model the cached copy lacks", async () => {
    const listing = (ids: string[]) => async () =>
      Response.json({
        data: ids.map((id) => ({ id, pricing: { prompt: "0.000001", completion: "0.000001" } })),
      });
    const first = vi.fn(listing(["vendor/old"]));
    await getBillingModelCatalog(["vendor/old"], Date.now(), first);
    const second = vi.fn(listing(["vendor/old", "vendor/new"]));
    const [a, b] = await Promise.all([
      getBillingModelCatalog(["vendor/new"], Date.now(), second),
      getBillingModelCatalog(["vendor/new"], Date.now(), second),
    ]);
    expect(second).toHaveBeenCalledOnce();
    expect(a.rates.has("vendor/new")).toBe(true);
    expect(b.rates.has("vendor/new")).toBe(true);
    // Known models never refetch inside the TTL; an unknown one stays missing.
    const third = vi.fn(listing(["vendor/old", "vendor/new"]));
    await getBillingModelCatalog(["vendor/old", "vendor/new"], Date.now(), third);
    expect(third).not.toHaveBeenCalled();
    expect(
      (await getBillingModelCatalog(["vendor/gone"], Date.now(), third)).rates.has("vendor/gone"),
    ).toBe(false);
    expect(third).toHaveBeenCalledOnce();
  });

  it("throws when no copy was ever fetched", async () => {
    await expect(
      getBillingModelCatalog([], Date.now(), async () => new Response("down", { status: 503 })),
    ).rejects.toThrow(/503/);
  });
});
