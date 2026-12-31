/**
 * Parser for WorkBuddy custom model configs (`~/.workbuddy/models.json` and
 * `~/.workbuddy-ai/models.json`).
 */

import { bindingForCustomModel, type CatalogApiStyle } from "./model-catalog.js";
import {
  asRecord,
  finishDraft,
  firstSecret,
  firstString,
  positiveInt,
  resolveApiStyle,
  resolveSecret,
  secretFromAuthHeader,
  type ModelConfigImportDraft,
  type ModelConfigImportEnv,
} from "./model-config-import-common.js";
import { inferEndpointProfile } from "./provider-endpoint.js";
import { matchNamedPreset, normalizeEndpointUrl } from "./provider-presets.js";
import type { ModelBinding, ThinkingLevel } from "./types.js";

function resolveWorkBuddyEndpoint(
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
  const profile = inferEndpointProfile({
    baseUrl: trimmed,
    apiStyle: resolvedExplicit,
    explicitApiStyle: Boolean(resolvedExplicit),
  });
  if (!profile) {
    // Reject invalid URLs and URLs carrying inline credentials/query/fragments
    // so secrets embedded in `url` never leak onto `baseUrl` or public candidates.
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

function bindingFromWorkBuddyModel(record: Record<string, unknown>, id: string): ModelBinding {
  const base = bindingForCustomModel(id);
  const contextWindow = positiveInt(
    record.maxInputTokens ??
      record.contextWindow ??
      record.context_window ??
      record.max_input_tokens,
  );
  const maxTokens = positiveInt(
    record.maxOutputTokens ??
      record.maxTokens ??
      record.max_output_tokens ??
      record.max_tokens,
  );
  const supportsImages =
    record.supportsImages === true ||
    record.supportsVision === true ||
    record.vision === true
      ? true
      : base.supportsImages;
  const reasoning =
    record.reasoning === true ||
    record.supportsReasoning === true ||
    record.thinking === true;
  return {
    ...base,
    contextWindow: contextWindow ?? base.contextWindow,
    contextWindowSource: contextWindow === undefined ? base.contextWindowSource : "user",
    maxTokens: maxTokens ?? base.maxTokens,
    maxTokensSource: maxTokens === undefined ? base.maxTokensSource : "user",
    supportsImages,
    ...(reasoning
      ? {
          thinkingLevels: ["off", "low", "medium", "high"] satisfies ThinkingLevel[],
          defaultThinkingLevel: "medium",
        }
      : {}),
  };
}

function slugExternalId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 64) || "workbuddy";
}

function hostFromUrl(rawUrl: string | null): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).host || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parse WorkBuddy's `models.json` (either `{ models: [...] }` or a bare model
 * array). Delegates endpoint normalization and protocol inference to
 * `inferEndpointProfile`, then groups entries sharing `(baseUrl, apiStyle, apiKey)`.
 */
export function parseWorkBuddyModelConfig(
  modelsJson: unknown,
  env: ModelConfigImportEnv = {},
): ModelConfigImportDraft[] {
  const entries = Array.isArray(modelsJson)
    ? modelsJson
    : Array.isArray(asRecord(modelsJson)?.models)
      ? (asRecord(modelsJson)!.models as unknown[])
      : [];
  if (entries.length === 0) return [];

  type Group = {
    baseUrl: string | null;
    apiStyle: CatalogApiStyle;
    secretValue?: string;
    vendor?: string;
    firstModelName?: string;
    modelIds: string[];
    models: ModelBinding[];
    supportsReasoning: boolean;
  };

  const groups = new Map<string, Group>();
  for (const raw of entries) {
    const record = asRecord(raw);
    if (!record) continue;
    const id = firstString(record.id, record.model, record.modelId);
    if (!id) continue;
    const rawUrl = firstString(
      record.url,
      record.baseUrl,
      record.baseURL,
      record.endpoint,
      record.apiBase,
    );
    const { baseUrl, apiStyle, rejected } = resolveWorkBuddyEndpoint(
      rawUrl,
      firstString(record.apiStyle, record.api, record.protocol),
    );
    if (rejected) continue;
    const secret = firstSecret(
      resolveSecret(record.apiKey ?? record.api_key ?? record.token, env),
      secretFromAuthHeader(record.headers),
    );
    if (!baseUrl && !secret) continue;

    const vendor = firstString(record.vendor, record.provider);
    const normalizedUrlKey = normalizeEndpointUrl(baseUrl ?? undefined);
    const groupKey = `${normalizedUrlKey || (vendor ?? "").toLowerCase()}\n${apiStyle}\n${secret ?? ""}`;
    const binding = bindingFromWorkBuddyModel(record, id);
    const reasoning =
      record.reasoning === true ||
      record.supportsReasoning === true ||
      record.thinking === true;

    const existing = groups.get(groupKey);
    if (existing) {
      existing.modelIds.push(id);
      existing.models.push(binding);
      if (reasoning) existing.supportsReasoning = true;
      if (!existing.vendor && vendor) existing.vendor = vendor;
    } else {
      groups.set(groupKey, {
        baseUrl,
        apiStyle,
        secretValue: secret,
        vendor,
        firstModelName: firstString(record.name, record.label),
        modelIds: [id],
        models: [binding],
        supportsReasoning: reasoning,
      });
    }
  }

  const drafts: ModelConfigImportDraft[] = [];
  const usedIds = new Map<string, number>();
  for (const group of groups.values()) {
    const isGenericVendor =
      !group.vendor || /^(custom|other|default)$/i.test(group.vendor.trim());
    const preset = matchNamedPreset({
      vendorKey: isGenericVendor ? undefined : group.vendor,
      baseUrl: group.baseUrl ?? undefined,
      apiStyle: group.apiStyle,
    });
    const host = hostFromUrl(group.baseUrl);
    const displayName =
      (!isGenericVendor ? group.vendor : undefined) ??
      preset?.name ??
      host ??
      group.firstModelName ??
      "WorkBuddy";
    const baseSlug = slugExternalId(
      (!isGenericVendor ? group.vendor! : undefined) ??
        preset?.vendorKey ??
        host ??
        group.modelIds[0] ??
        "workbuddy",
    );
    const seenCount = usedIds.get(baseSlug) ?? 0;
    usedIds.set(baseSlug, seenCount + 1);
    const externalId = seenCount === 0 ? baseSlug : `${baseSlug}-${seenCount + 1}`;

    const draft = finishDraft({
      source: "workbuddy",
      externalId,
      name: displayName,
      baseUrl: group.baseUrl,
      apiStyle: group.apiStyle,
      vendorHint: isGenericVendor ? "custom" : group.vendor,
      modelIds: group.modelIds,
      secretValue: group.secretValue,
      supportsReasoning: group.supportsReasoning || undefined,
      models: group.models,
    });
    if (draft) drafts.push(draft);
  }
  return drafts;
}
