import { catalogOutputLimits, type ModelProtocol, protocolForModel } from "@cockpit-chess/chess";
import { env } from "@cockpit-chess/env/shared";
import { z } from "zod";

/**
 * The hosted model catalog behind the create-match picker: OpenRouter's public
 * `GET /models` (no key is sent; the worker prices runs from the same endpoint),
 * filtered to the models the worker can run, cached in memory for an hour with
 * one fetch in flight at a time. A failed refresh keeps serving the last good
 * copy, marked stale, and the next request tries upstream again.
 */
export const openRouterModelsUrl = () => `${env.OPENROUTER_ORIGIN}/api/v1/models`;
export const CATALOG_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
/** Bounds the response the server keeps (OpenRouter lists a few hundred models). */
const MAX_MODELS = 1000;

export type CatalogModel = {
  id: string;
  name: string;
  provider: string;
  contextLength: number | null;
  /** The model's own maximum output per reply in tokens, when OpenRouter lists one. */
  maxOutputTokens: number | null;
  /** USD per million tokens, as OpenRouter quotes them. */
  promptPerMillion: number;
  completionPerMillion: number;
  tools: boolean;
  protocol: ModelProtocol;
};
export type ModelCatalog = {
  models: CatalogModel[];
  fetchedAt: string;
  /** True while the last refresh failed and an older copy is being served. */
  stale: boolean;
};

const entrySchema = z.object({
  id: z.string().min(1).max(160),
  name: z.string().max(200).optional(),
  context_length: z.number().nullish(),
  architecture: z.object({ output_modalities: z.array(z.string()).optional() }).nullish(),
  pricing: z.object({ prompt: z.unknown(), completion: z.unknown() }).nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  top_provider: z.unknown().optional(),
});

/** Same rule as the worker: a finite, non-negative per-token quote, or the model cannot run. */
function price(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** "OpenAI: GPT-4.1 Nano" → { provider: "OpenAI", name: "GPT-4.1 Nano" }. */
function splitName(id: string, raw: string | undefined) {
  const slug = id.replace(/^~/, "").split("/")[0] ?? id;
  const label = raw?.trim() || id;
  const match = /^([^:]{1,40}):\s+(.+)$/.exec(label);
  return match?.[1] && match[2]
    ? { provider: match[1].trim(), name: match[2].trim() }
    : { provider: slug, name: label };
}

/** What the worker bills a model at: per-token quotes rounded UP to micro-USD per million tokens. */
export type BillingRate = { inputMicrosPerMillion: number; outputMicrosPerMillion: number };

export function parseCatalog(body: unknown): CatalogModel[] {
  return parseCatalogEntries(body).map((entry) => entry.model);
}

function parseCatalogEntries(body: unknown): { model: CatalogModel; rate: BillingRate }[] {
  const data =
    typeof body === "object" && body !== null && "data" in body && Array.isArray(body.data)
      ? body.data
      : [];
  const models: { model: CatalogModel; rate: BillingRate }[] = [];
  for (const raw of data.slice(0, MAX_MODELS)) {
    const entry = entrySchema.safeParse(raw);
    if (!entry.success) continue;
    const { id, architecture, pricing, supported_parameters } = entry.data;
    const outputs = architecture?.output_modalities;
    if (outputs && !outputs.includes("text")) continue;
    const prompt = price(pricing?.prompt);
    const completion = price(pricing?.completion);
    if (prompt === null || completion === null) continue;
    const contextLength = entry.data.context_length;
    const model: CatalogModel = {
      id,
      ...splitName(id, entry.data.name),
      contextLength:
        typeof contextLength === "number" && Number.isFinite(contextLength) && contextLength > 0
          ? Math.round(contextLength)
          : null,
      maxOutputTokens: catalogOutputLimits(entry.data).maxOutputTokens,
      // OpenRouter quotes USD per token; round away float noise at the per-million scale.
      promptPerMillion: Math.round(prompt * 1e6 * 1e6) / 1e6,
      completionPerMillion: Math.round(completion * 1e6 * 1e6) / 1e6,
      tools: supported_parameters?.includes("tools") ?? false,
      protocol: protocolForModel(id),
    };
    models.push({
      model,
      // Unlike the display price above, never rounded down: budgets reserve with these.
      rate: {
        inputMicrosPerMillion: Math.ceil(prompt * 1e12),
        outputMicrosPerMillion: Math.ceil(completion * 1e12),
      },
    });
  }
  return models.sort(
    (a, b) =>
      a.model.provider.localeCompare(b.model.provider) || a.model.name.localeCompare(b.model.name),
  );
}

type CacheState = {
  value: ModelCatalog | null;
  expiresAt: number;
  inflight: Promise<ModelCatalog> | null;
};
const cache: CacheState = { value: null, expiresAt: 0, inflight: null };
/** Billing rates of each fetched (never stale-marked) catalog object. */
const billingRates = new WeakMap<ModelCatalog, Map<string, BillingRate>>();

/** Passive trusted snapshot for erasure; never refresh or wait on upstream IO. */
export function getCachedModelCatalog(): ModelCatalog | null {
  return cache.value;
}

export function resetModelCatalogCache() {
  cache.value = null;
  cache.expiresAt = 0;
  cache.inflight = null;
}

async function fetchCatalog(fetcher: typeof fetch): Promise<ModelCatalog> {
  const response = await fetcher(openRouterModelsUrl(), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Model catalog responded ${response.status}`);
  const entries = parseCatalogEntries(await response.json());
  if (entries.length === 0) throw new Error("Model catalog is empty");
  const catalog = {
    models: entries.map((entry) => entry.model),
    fetchedAt: new Date().toISOString(),
    stale: false,
  };
  billingRates.set(catalog, new Map(entries.map((entry) => [entry.model.id, entry.rate])));
  return catalog;
}

/** The cached catalog; throws only when no copy has ever been fetched. */
export async function getModelCatalog(
  now = Date.now(),
  fetcher: typeof fetch = fetch,
): Promise<ModelCatalog> {
  if (cache.value && now < cache.expiresAt) return cache.value;
  if (!cache.inflight) {
    cache.inflight = fetchCatalog(fetcher)
      .then((value) => {
        cache.value = value;
        cache.expiresAt = Date.now() + CATALOG_TTL_MS;
        return value;
      })
      .finally(() => {
        cache.inflight = null;
      });
  }
  try {
    return await cache.inflight;
  } catch (error) {
    if (cache.value) {
      // Serve the older copy, marked stale so the picker can say so. It stays
      // expired, so the next request (a retry, or the picker's poll) tries
      // upstream again; the in-flight promise keeps that to one fetch at a time.
      cache.value = { ...cache.value, stale: true };
      cache.expiresAt = 0;
      return cache.value;
    }
    throw error;
  }
}

/**
 * The catalog a paid run is priced from: the same cached copy as the picker,
 * but only while it is fresh (fetched within the TTL). A stale copy kept after
 * a failed refresh is fine to display and never prices spending, so a run then
 * fails before any request instead of reserving at old prices. A model the
 * cached copy lacks (newly listed since this process fetched, while the
 * server's picker already offers it) refetches once, coalesced with any
 * refresh in flight; a model still missing then cannot run.
 */
export async function getBillingModelCatalog(
  modelIds: readonly string[] = [],
  now = Date.now(),
  fetcher: typeof fetch = fetch,
): Promise<{ models: Map<string, CatalogModel>; rates: Map<string, BillingRate> }> {
  let catalog = await getModelCatalog(now, fetcher);
  if (!catalog.stale && modelIds.some((id) => !billingRates.get(catalog)?.has(id))) {
    if (cache.value === catalog) cache.expiresAt = 0;
    catalog = await getModelCatalog(now, fetcher);
  }
  const rates = billingRates.get(catalog);
  const age = now - Date.parse(catalog.fetchedAt);
  if (catalog.stale || !rates || !(age >= -60_000 && age <= CATALOG_TTL_MS))
    throw new Error("Model catalog is stale");
  return { models: new Map(catalog.models.map((model) => [model.id, model])), rates };
}
