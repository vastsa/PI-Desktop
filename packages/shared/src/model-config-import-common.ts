/**
 * Shared types and pure helper functions for model-config import parsers.
 */

import {
  bindingForCustomModel,
  type CatalogApiStyle,
} from "./model-catalog.js";
import { inferEndpointProfile } from "./provider-endpoint.js";
import { matchNamedPreset } from "./provider-presets.js";
import type {
  ModelBinding,
  ModelLimitSource,
  ThinkingLevel,
} from "./types.js";

export const MODEL_CONFIG_IMPORT_SOURCES = [
  "claude-code",
  "opencode",
  "codex",
  "pi",
  "cc-switch",
  "workbuddy",
  "deepseek-harness",
] as const;

export type ModelConfigImportSource = (typeof MODEL_CONFIG_IMPORT_SOURCES)[number];

export type ModelConfigImportCandidate = {
  source: ModelConfigImportSource;
  externalId: string;
  name: string;
  baseUrl: string | null;
  apiStyle: CatalogApiStyle;
  modelIds: string[];
  hasSecret: boolean;
};

export type ModelConfigImportDraft = ModelConfigImportCandidate & {
  vendorKey: string;
  models: ModelBinding[];
  secretValue?: string;
  supportsReasoning?: boolean;
};

export type ModelConfigImportRunResult = {
  imported: number;
  skipped: number;
  failed: number;
};

export type ModelConfigImportEnv = Record<string, string | undefined>;

/** One provider row from CC Switch (`~/.cc-switch/cc-switch.db` or legacy JSON). */
export type CcSwitchProviderRow = {
  id: string;
  appType: string;
  name: string;
  settingsConfig: unknown;
};

export type DraftSeed = {
  source: ModelConfigImportSource;
  externalId: string;
  name: string;
  baseUrl?: string | null;
  apiStyle: CatalogApiStyle;
  vendorHint?: string;
  modelIds: string[];
  secretValue?: string;
  supportsReasoning?: boolean;
  models?: ModelBinding[];
};

const MAX_MODELS_PER_PROVIDER = 64;
const MAX_NAME_LENGTH = 80;

const API_STYLE_ALIASES: Record<string, CatalogApiStyle> = {
  chat: "chat_completions",
  chat_completions: "chat_completions",
  "chat-completions": "chat_completions",
  completions: "chat_completions",
  "openai-chat": "chat_completions",
  "openai-completions": "chat_completions",
  openai_completions: "chat_completions",
  responses: "responses",
  "openai-responses": "responses",
  openai_responses: "responses",
  anthropic: "anthropic_messages",
  anthropic_messages: "anthropic_messages",
  "anthropic-messages": "anthropic_messages",
  google: "google_generative_ai",
  google_generative_ai: "google_generative_ai",
  "google-generative-ai": "google_generative_ai",
  openai_codex_responses: "openai_codex_responses",
  "openai-codex-responses": "openai_codex_responses",
  "openai-codex": "openai_codex_responses",
  pi_messages: "pi_messages",
  "pi-messages": "pi_messages",
  opencode_go: "opencode_go",
  "opencode-go": "opencode_go",
};

export function finishDraft(seed: DraftSeed): ModelConfigImportDraft | null {
  const modelIds = uniqueModelIds(seed.modelIds).slice(0, MAX_MODELS_PER_PROVIDER);
  if (modelIds.length === 0) return null;
  const trimmedUrl = seed.baseUrl?.trim() || null;
  const preset = matchNamedPreset({
    vendorKey: seed.vendorHint,
    baseUrl: trimmedUrl ?? undefined,
    apiStyle: seed.apiStyle,
  });
  const vendorKey =
    trimmedUrl && !preset
      ? "custom"
      : (preset?.vendorKey ??
        (seed.vendorHint && seed.vendorHint !== "custom" ? seed.vendorHint : "custom"));
  const models =
    seed.models && seed.models.length > 0
      ? dedupeBindings(seed.models).slice(0, MAX_MODELS_PER_PROVIDER)
      : modelIds.map((id) => bindingForCustomModel(id));
  if (models.length === 0) return null;
  const secret = sanitizeSecret(seed.secretValue);
  return {
    source: seed.source,
    externalId: seed.externalId.trim() || "default",
    name: clipName(seed.name || preset?.name || seed.externalId),
    baseUrl: trimmedUrl,
    apiStyle: seed.apiStyle,
    modelIds: models.map((model) => model.id),
    hasSecret: Boolean(secret),
    vendorKey,
    models,
    secretValue: secret,
    supportsReasoning: seed.supportsReasoning,
  };
}

export function clipName(name: string): string {
  const trimmed = name.replace(/\s+/g, " ").trim();
  if (!trimmed) return "Imported provider";
  return trimmed.length > MAX_NAME_LENGTH
    ? `${trimmed.slice(0, MAX_NAME_LENGTH - 1)}...`
    : trimmed;
}

export function resolveApiStyle(raw?: string | null): CatalogApiStyle | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase().replace(/\s+/g, "-");
  return API_STYLE_ALIASES[key] ?? API_STYLE_ALIASES[key.replace(/_/g, "-")];
}

/**
 * Validate and normalize an imported provider endpoint URL using the shared
 * `inferEndpointProfile` pipeline. Rejects scheme-less strings, non-HTTP(S)
 * URLs, and URLs containing inline credentials (`user:pass@`), query strings,
 * or fragments so secrets embedded in URLs never cross IPC or reach logs.
 */
export function validateAndNormalizeEndpoint(
  rawUrl?: string,
  explicitStyle?: string,
): { baseUrl: string | null; apiStyle: CatalogApiStyle; rejected: boolean } {
  const resolvedExplicit = resolveApiStyle(explicitStyle);
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) {
    return {
      baseUrl: null,
      apiStyle: resolvedExplicit ?? "chat_completions",
      rejected: false,
    };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return {
      baseUrl: null,
      apiStyle: resolvedExplicit ?? "chat_completions",
      rejected: true,
    };
  }
  const profile = inferEndpointProfile({
    baseUrl: trimmed,
    apiStyle: resolvedExplicit,
    explicitApiStyle: Boolean(resolvedExplicit),
  });
  if (!profile) {
    return {
      baseUrl: null,
      apiStyle: resolvedExplicit ?? "chat_completions",
      rejected: true,
    };
  }
  return {
    baseUrl: profile.effectiveBaseUrl,
    apiStyle: profile.apiStyle,
    rejected: false,
  };
}

export function resolveSecret(raw: unknown, env: ModelConfigImportEnv): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("env:")) {
    const name = trimmed.slice(4).trim();
    return name ? sanitizeSecret(env[name]) : undefined;
  }
  const braced = trimmed.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (braced) return sanitizeSecret(env[braced[1]]);
  return sanitizeSecret(trimmed);
}

export function isPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(trimmed)) return true;
  if (/your[_-]?api[_-]?key/i.test(trimmed)) return true;
  if (/^changeme$/i.test(trimmed)) return true;
  if (/^x+$/i.test(trimmed)) return true;
  return false;
}

export function sanitizeSecret(value?: string | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || isPlaceholderSecret(trimmed)) return undefined;
  return trimmed;
}

export function firstSecret(...values: Array<string | undefined | null>): string | undefined {
  for (const value of values) {
    const secret = sanitizeSecret(value);
    if (secret) return secret;
  }
  return undefined;
}

export function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function uniqueModelIds(values: Array<string | undefined | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const id = value?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function stringMap(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (!record) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(record)) {
    if (typeof raw === "string" && raw.trim()) out[key] = raw;
  }
  return out;
}

export function modelIdsFromUnknown(value: unknown): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(modelIdFromUnknown).filter((id): id is string => !!id);
  const record = asRecord(value);
  if (!record) return [];
  return Object.keys(record).filter((key) => key.trim());
}

export function modelIdFromUnknown(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  const record = asRecord(value);
  return firstString(record?.id, record?.model, record?.modelID, record?.modelId);
}

export function modelBindingsFromUnknown(value: unknown, fallbackIds: string[]): ModelBinding[] {
  const record = asRecord(value);
  if (record) {
    const bindings: ModelBinding[] = [];
    for (const [id, raw] of Object.entries(record)) {
      const binding = bindingFromGenericModel(id, asRecord(raw));
      if (binding) bindings.push(binding);
    }
    if (bindings.length > 0) return bindings;
  }
  if (Array.isArray(value)) {
    const bindings = value
      .map((entry) => bindingFromGenericModel(modelIdFromUnknown(entry) ?? "", asRecord(entry)))
      .filter((binding): binding is ModelBinding => binding !== null);
    if (bindings.length > 0) return bindings;
  }
  return fallbackIds.map((id) => bindingForCustomModel(id));
}

export function bindingFromGenericModel(
  id: string,
  record: Record<string, unknown> | null,
): ModelBinding | null {
  const modelId = firstString(id, record?.id);
  if (!modelId) return null;
  const base = bindingForCustomModel(modelId);
  const limit = asRecord(record?.limit);
  const contextWindow = positiveInt(
    record?.contextWindow ?? record?.context_window ?? limit?.context,
  );
  const maxTokens = positiveInt(
    record?.maxTokens ?? record?.max_tokens ?? record?.maxOutputTokens ?? limit?.output,
  );
  return {
    ...base,
    contextWindow: contextWindow ?? base.contextWindow,
    contextWindowSource:
      importedModelLimitSource(record?.contextWindowSource) ??
      (contextWindow === undefined ? base.contextWindowSource : "user"),
    maxTokens: maxTokens ?? base.maxTokens,
    maxTokensSource:
      importedModelLimitSource(record?.maxTokensSource) ??
      (maxTokens === undefined ? base.maxTokensSource : "user"),
    ...(record?.nativeWebSearch === true || record?.native_web_search === true
      ? { nativeWebSearch: true }
      : {}),
    ...(record?.fastModeAllowed === true || record?.fast_mode_allowed === true
      ? { fastModeAllowed: true }
      : {}),
  };
}

function importedModelLimitSource(value: unknown): ModelLimitSource | undefined {
  return value === "catalog" || value === "user" ? value : undefined;
}

export function bindingFromPiModel(value: unknown): ModelBinding | null {
  if (typeof value === "string") return bindingForCustomModel(value);
  const record = asRecord(value);
  const id = firstString(record?.id);
  if (!id) return null;
  const binding = bindingFromGenericModel(id, record);
  if (!binding) return null;
  const input = Array.isArray(record?.input) ? record.input : [];
  const supportsImages = input.includes("image") ? true : binding.supportsImages;
  if (record?.reasoning === true) {
    return {
      ...binding,
      thinkingLevels: ["off", "low", "medium", "high"] satisfies ThinkingLevel[],
      defaultThinkingLevel: "medium",
      supportsImages,
    };
  }
  return supportsImages === binding.supportsImages ? binding : { ...binding, supportsImages };
}

export function dedupeBindings(models: ModelBinding[]): ModelBinding[] {
  const seen = new Set<string>();
  const out: ModelBinding[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ ...model, id });
  }
  return out;
}

export function positiveInt(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.round(n);
}

export function authHeaderValue(headers: unknown): string | undefined {
  const record = asRecord(headers);
  return firstString(
    record?.Authorization,
    record?.authorization,
    record?.["x-api-key"],
    record?.["X-Api-Key"],
  );
}

export function secretFromAuthHeader(headers: unknown): string | undefined {
  const value = authHeaderValue(headers);
  if (!value) return undefined;
  const bearer = value.match(/^Bearer\s+(.+)$/i);
  return sanitizeSecret(bearer ? bearer[1] : value);
}
