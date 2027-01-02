import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { catalogModelIdsMatch } from "@pi-desktop/shared";

import { modelConfigFromPi, type ModelConfig } from "./model-capabilities.js";

type IndexedModel = {
  providerId: string;
  origin: string | undefined;
  model: Model<Api>;
};

let indexCache: {
  all: IndexedModel[];
  byProvider: Map<string, IndexedModel[]>;
  byOrigin: Map<string, IndexedModel[]>;
} | null = null;

function originOf(url: string | undefined): string | undefined {
  if (!url?.trim()) return undefined;
  try {
    return new URL(url.trim()).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function modelIndex() {
  if (indexCache) return indexCache;
  const all: IndexedModel[] = [];
  const byProvider = new Map<string, IndexedModel[]>();
  const byOrigin = new Map<string, IndexedModel[]>();
  for (const provider of builtinProviders()) {
    const providerId = provider.id.trim().toLowerCase();
    for (const model of provider.getModels()) {
      const origin = originOf(model.baseUrl);
      const entry: IndexedModel = { providerId, origin, model };
      all.push(entry);
      const list = byProvider.get(providerId) ?? [];
      list.push(entry);
      byProvider.set(providerId, list);
      if (origin) {
        const originList = byOrigin.get(origin) ?? [];
        originList.push(entry);
        byOrigin.set(origin, originList);
      }
    }
  }
  indexCache = { all, byProvider, byOrigin };
  return indexCache;
}

function findInPool(pool: readonly IndexedModel[] | undefined, modelId: string): Model<Api> | undefined {
  if (!pool?.length) return undefined;
  const exact = modelId.trim().toLowerCase();
  const direct = pool.find((entry) => entry.model.id.trim().toLowerCase() === exact);
  if (direct) return direct.model;
  return pool.find((entry) => catalogModelIdsMatch(entry.model.id, modelId))?.model;
}

const VENDOR_ALIASES: Record<string, readonly string[]> = {
  google: ["google", "google-gemini-cli", "google-vertex"],
  gemini: ["google", "google-gemini-cli"],
  openai: ["openai", "openai-codex"],
  anthropic: ["anthropic"],
  deepseek: ["deepseek"],
  xai: ["xai"],
  groq: ["groq"],
  mistral: ["mistral"],
  openrouter: ["openrouter"],
};

/**
 * Look up bundled Pi model metadata for headless hosts that do not run the
 * Electron models.dev catalog. Matches vendor/origin first, then falls back
 * across built-in providers so proxies serving standard models still inherit
 * reasoning, vision, and context limits.
 */
export function lookupBuiltinModelConfig(
  provider: { vendorKey?: string; baseUrl?: string },
  modelId: string,
): ModelConfig | undefined {
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  const idx = modelIndex();
  const vendor = provider.vendorKey?.trim().toLowerCase();
  if (vendor && vendor !== "custom") {
    const candidates = VENDOR_ALIASES[vendor] ?? [vendor];
    for (const candidate of candidates) {
      const hit = findInPool(idx.byProvider.get(candidate), trimmed);
      if (hit) return modelConfigFromPi(hit);
    }
  }
  const origin = originOf(provider.baseUrl);
  if (origin) {
    const hit = findInPool(idx.byOrigin.get(origin), trimmed);
    if (hit) return modelConfigFromPi(hit);
  }
  const fallback = findInPool(idx.all, trimmed);
  return fallback ? modelConfigFromPi(fallback) : undefined;
}
