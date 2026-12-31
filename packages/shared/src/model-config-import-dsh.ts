/**
 * Parser for DeepSeek Harness root model configuration files (`settings.yaml`,
 * `.credentials.yaml`, `cordis.patch.yml`).
 */

import type { CatalogApiStyle } from "./model-catalog.js";
import {
  asRecord,
  bindingFromPiModel,
  finishDraft,
  firstSecret,
  firstString,
  modelBindingsFromUnknown,
  modelIdsFromUnknown,
  resolveApiStyle,
  resolveSecret,
  sanitizeSecret,
  uniqueModelIds,
  validateAndNormalizeEndpoint,
  type ModelConfigImportDraft,
  type ModelConfigImportEnv,
} from "./model-config-import-common.js";
import type { ModelBinding } from "./types.js";
import {
  extractCordisPatchPlugins,
  isYamlJsExpression,
  parseYamlSubset,
  resolveYamlJsExpression,
} from "./yaml-subset.js";

export type DeepSeekHarnessModelConfigInput = {
  settingsYaml?: string | null;
  credentialsYaml?: string | null;
  patchYaml?: string | null;
};

type DshCredentialsLookup = {
  byKey: Record<string, string>;
  byProvider: Record<string, string>;
};

function parseDshCredentials(doc: unknown): DshCredentialsLookup {
  const byKey: Record<string, string> = {};
  const byProvider: Record<string, string> = {};
  const root = asRecord(doc);
  if (!root) return { byKey, byProvider };

  const assignProviderSecret = (providerId: string, value: unknown) => {
    const id = providerId.trim();
    if (!id) return;
    if (typeof value === "string") {
      const secret = sanitizeSecret(value);
      if (secret) {
        byProvider[id] = secret;
        byKey[id] = secret;
      }
      return;
    }
    const rec = asRecord(value);
    if (!rec) return;
    const secret = firstSecret(
      firstString(rec.apiKey, rec.api_key, rec.key, rec.token),
    );
    if (secret) byProvider[id] = secret;
  };

  for (const [key, value] of Object.entries(root)) {
    if (key === "providers") {
      const providers = asRecord(value);
      if (providers) {
        for (const [pid, raw] of Object.entries(providers)) {
          assignProviderSecret(pid, raw);
        }
      }
      continue;
    }
    if (key === "env") {
      const envMap = asRecord(value);
      if (envMap) {
        for (const [envName, envVal] of Object.entries(envMap)) {
          if (typeof envVal === "string") {
            const secret = sanitizeSecret(envVal);
            if (secret) byKey[envName] = secret;
          }
        }
      }
      continue;
    }
    assignProviderSecret(key, value);
  }
  return { byKey, byProvider };
}

function resolveDshTextValue(
  raw: unknown,
  env: ModelConfigImportEnv,
  credEnv: Record<string, string>,
): string | undefined {
  const mergedEnv: Record<string, string | undefined> = { ...credEnv, ...env };
  if (isYamlJsExpression(raw)) {
    const resolved = resolveYamlJsExpression(raw.expression, mergedEnv);
    if (!resolved.ok || resolved.missingVars.length > 0) return undefined;
    return resolved.value.trim() || undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("env:")) {
      const name = trimmed.slice(4).trim();
      return name ? mergedEnv[name]?.trim() || undefined : undefined;
    }
    const bracedEnv = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
    if (bracedEnv) return mergedEnv[bracedEnv[1]]?.trim() || undefined;
    const dollarMatch = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(trimmed);
    if (dollarMatch) return mergedEnv[dollarMatch[1]]?.trim() || undefined;
    return trimmed;
  }
  return undefined;
}

function resolveDshValue(
  raw: unknown,
  env: ModelConfigImportEnv,
  credEnv: Record<string, string>,
): string | undefined {
  if (isYamlJsExpression(raw)) {
    return sanitizeSecret(resolveDshTextValue(raw, env, credEnv));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const mergedEnv: Record<string, string | undefined> = { ...credEnv, ...env };
    const dollarMatch = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(trimmed);
    if (dollarMatch) return sanitizeSecret(mergedEnv[dollarMatch[1]]);
    return resolveSecret(trimmed, mergedEnv);
  }
  return undefined;
}

function resolveDshEndpointField(
  record: Record<string, unknown>,
  explicitStyle: string | undefined,
  env: ModelConfigImportEnv,
  credEnv: Record<string, string>,
): {
  specified: boolean;
  baseUrl: string | null;
  apiStyle: CatalogApiStyle;
  rejected: boolean;
} {
  const rawField = record.baseURL ?? record.baseUrl ?? record.url;
  const hasField =
    rawField !== undefined &&
    rawField !== null &&
    !(typeof rawField === "string" && rawField.trim() === "");
  if (!hasField) {
    return {
      specified: false,
      baseUrl: null,
      apiStyle: resolveApiStyle(explicitStyle) ?? "chat_completions",
      rejected: false,
    };
  }
  const resolved = resolveDshTextValue(rawField, env, credEnv);
  if (!resolved) {
    // An explicit URL (e.g. `!!js process.env.PROXY_URL` or `${PROXY_URL}`)
    // failed to resolve. Never drop it or fall back to an official default
    // endpoint, which could route a custom API key to the wrong host.
    return {
      specified: true,
      baseUrl: null,
      apiStyle: resolveApiStyle(explicitStyle) ?? "chat_completions",
      rejected: true,
    };
  }
  const validated = validateAndNormalizeEndpoint(resolved, explicitStyle);
  return {
    specified: true,
    baseUrl: validated.baseUrl,
    apiStyle: validated.apiStyle,
    rejected: validated.rejected,
  };
}

function uniqueExternalId(preferred: string, fallbacks: string[], used: Set<string>): string {
  for (const candidate of [preferred, ...fallbacks]) {
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  let suffix = 2;
  while (used.has(`${preferred}-${suffix}`)) {
    suffix += 1;
  }
  const chosen = `${preferred}-${suffix}`;
  used.add(chosen);
  return chosen;
}

function resolveDshHeadersSecret(
  headers: unknown,
  env: ModelConfigImportEnv,
  credEnv: Record<string, string>,
): string | undefined {
  const rec = asRecord(headers);
  if (!rec) return undefined;
  const raw =
    rec.Authorization ?? rec.authorization ?? rec["x-api-key"] ?? rec["X-Api-Key"];
  const resolved = resolveDshValue(raw, env, credEnv);
  if (!resolved) return undefined;
  const bearer = resolved.match(/^Bearer\s+(.+)$/i);
  return sanitizeSecret(bearer ? bearer[1] : resolved);
}

function parseYamlSafe(text: string | null | undefined): unknown | null {
  if (!text || !text.trim()) return null;
  try {
    return parseYamlSubset(text);
  } catch {
    return null;
  }
}

function isDshPluginMatch(
  row: { id?: string; name?: string },
  shortName: string,
): boolean {
  const id = (row.id ?? "").toLowerCase();
  const name = (row.name ?? "").toLowerCase();
  return (
    id === shortName ||
    name === shortName ||
    name === `@deepseek-ai/dsh-${shortName}` ||
    name.endsWith(`/dsh-${shortName}`)
  );
}

/**
 * Parse DeepSeek Harness root config files (`settings.yaml`,
 * `.credentials.yaml`, `cordis.patch.yml`).
 *
 * Supports both top-level mapping syntax (`llm-pi-ai: { providers: ... }`) and
 * `- insert:` plugin rows in `cordis.patch.yml`, with `settings.yaml` taking
 * final precedence. Cordis `!!js` values are resolved statically against `env`
 * without executing JavaScript; unsupported expressions are ignored.
 */
export function parseDeepSeekHarnessModelConfig(
  input: DeepSeekHarnessModelConfigInput,
  env: ModelConfigImportEnv = {},
): ModelConfigImportDraft[] {
  const settingsDoc = parseYamlSafe(input.settingsYaml);
  const credentialsDoc = parseYamlSafe(input.credentialsYaml);
  const patchDoc = parseYamlSafe(input.patchYaml);

  if (settingsDoc == null && credentialsDoc == null && patchDoc == null) {
    return [];
  }

  const credentials = parseDshCredentials(credentialsDoc);
  const settingsRoot = asRecord(settingsDoc) ?? {};
  const patchRoot = asRecord(patchDoc) ?? {};
  const patchRows = patchDoc ? extractCordisPatchPlugins(patchDoc) : [];

  const defaultModelBlock =
    asRecord(settingsRoot["agent-default-model"]) ??
    asRecord(patchRoot["agent-default-model"]);
  const defaultProviderId = firstString(
    defaultModelBlock?.provider,
    defaultModelBlock?.providerId,
  );
  const defaultModelId = firstString(
    defaultModelBlock?.model,
    defaultModelBlock?.modelId,
  );

  // Merge provider definitions: patch top-level -> patch plugin rows -> settings.yaml.
  const piAiProviders: Record<string, Record<string, unknown>> = {};
  const mergeProvidersFrom = (rawContainer: unknown) => {
    const container = asRecord(rawContainer);
    const providers = asRecord(container?.providers);
    if (!providers) return;
    for (const [providerId, rawProvider] of Object.entries(providers)) {
      const rec = asRecord(rawProvider);
      if (!rec) continue;
      piAiProviders[providerId] = { ...(piAiProviders[providerId] ?? {}), ...rec };
    }
  };

  mergeProvidersFrom(patchRoot["llm-pi-ai"]);
  for (const row of patchRows) {
    if (row.disabled) continue;
    if (isDshPluginMatch(row, "llm-pi-ai")) {
      mergeProvidersFrom(row.config);
    }
  }
  mergeProvidersFrom(settingsRoot["llm-pi-ai"]);

  // Merge llm-deepseek config: patch top-level -> patch plugin rows -> settings.yaml.
  let deepseekConfig: Record<string, unknown> | null = null;
  const patchTopDeepseek = asRecord(patchRoot["llm-deepseek"]);
  if (patchTopDeepseek) {
    deepseekConfig = { ...patchTopDeepseek };
  }
  for (const row of patchRows) {
    if (row.disabled) continue;
    if (isDshPluginMatch(row, "llm-deepseek")) {
      deepseekConfig = { ...(deepseekConfig ?? {}), ...(row.config ?? {}) };
    }
  }
  const settingsDeepseek = asRecord(settingsRoot["llm-deepseek"]);
  if (settingsDeepseek) {
    deepseekConfig = { ...(deepseekConfig ?? {}), ...settingsDeepseek };
  }

  const drafts: ModelConfigImportDraft[] = [];
  const usedExternalIds = new Set<string>();

  for (const [providerId, record] of Object.entries(piAiProviders)) {
    const endpoint = resolveDshEndpointField(
      record,
      firstString(record.api, record.apiStyle, record.protocol),
      env,
      credentials.byKey,
    );
    if (endpoint.rejected) continue;
    const { baseUrl, apiStyle } = endpoint;
    const apiKeyEnv = firstString(record.apiKeyEnv, record.api_key_env);
    const secret = firstSecret(
      resolveDshValue(record.apiKey ?? record.api_key, env, credentials.byKey),
      apiKeyEnv ? sanitizeSecret(env[apiKeyEnv] ?? credentials.byKey[apiKeyEnv]) : undefined,
      credentials.byProvider[providerId],
      resolveDshHeadersSecret(record.headers, env, credentials.byKey),
    );
    const rawModels = record.models;
    const ownModelIds = modelIdsFromUnknown(rawModels);
    const fallbackModel =
      defaultProviderId === providerId ? defaultModelId : undefined;
    const modelIds = uniqueModelIds([
      ...ownModelIds,
      ...(ownModelIds.length === 0 ? [fallbackModel] : []),
    ]);
    if (modelIds.length === 0) continue;
    if (!baseUrl && !secret) continue;

    const reasoning =
      Array.isArray(rawModels) &&
      rawModels.some((entry) => asRecord(entry)?.reasoning === true);
    const externalId = uniqueExternalId(providerId, [], usedExternalIds);
    const draft = finishDraft({
      source: "deepseek-harness",
      externalId,
      name: firstString(record.name, record.label) || providerId,
      baseUrl,
      apiStyle,
      vendorHint: providerId,
      modelIds,
      secretValue: secret,
      supportsReasoning: reasoning || undefined,
      models: Array.isArray(rawModels)
        ? rawModels
            .map((entry) => bindingFromPiModel(entry))
            .filter((binding): binding is ModelBinding => binding !== null)
        : modelBindingsFromUnknown(rawModels, modelIds),
    });
    if (draft) drafts.push(draft);
  }

  // DeepSeek official provider via `llm-deepseek` or explicit DeepSeek
  // credentials in `.credentials.yaml`.
  const deepseekCredSecret = firstSecret(
    credentials.byProvider["deepseek-official"],
    credentials.byProvider.deepseek,
    credentials.byProvider["llm-deepseek"],
    credentials.byKey.DEEPSEEK_API_KEY,
  );
  const defaultTargetsDeepseek = Boolean(
    defaultProviderId &&
      /^(deepseek|deepseek-official|llm-deepseek)$/i.test(defaultProviderId),
  );
  if (deepseekConfig || deepseekCredSecret || defaultTargetsDeepseek) {
    const cfg = deepseekConfig ?? {};
    const endpoint = resolveDshEndpointField(
      cfg,
      firstString(cfg.api, cfg.apiStyle),
      env,
      credentials.byKey,
    );
    if (!endpoint.rejected) {
      const apiKeyEnv = firstString(cfg.apiKeyEnv, cfg.api_key_env);
      const secret = firstSecret(
        resolveDshValue(cfg.apiKey ?? cfg.api_key, env, credentials.byKey),
        apiKeyEnv ? sanitizeSecret(env[apiKeyEnv] ?? credentials.byKey[apiKeyEnv]) : undefined,
        deepseekCredSecret,
        deepseekConfig || defaultTargetsDeepseek
          ? sanitizeSecret(env.DEEPSEEK_API_KEY)
          : undefined,
      );
      const baseUrl = endpoint.specified
        ? endpoint.baseUrl
        : secret || deepseekConfig || defaultTargetsDeepseek
          ? "https://api.deepseek.com"
          : null;
      const rawModels = cfg.models;
      const modelIds = uniqueModelIds([
        ...modelIdsFromUnknown(rawModels),
        firstString(cfg.model, cfg.defaultModel),
        defaultTargetsDeepseek ? defaultModelId : undefined,
      ]);
      const effectiveModelIds =
        modelIds.length > 0
          ? modelIds
          : secret || deepseekConfig
            ? ["deepseek-chat", "deepseek-reasoner"]
            : [];
      if (effectiveModelIds.length > 0 && (baseUrl || secret)) {
        const externalId = uniqueExternalId(
          "deepseek-official",
          ["llm-deepseek"],
          usedExternalIds,
        );
        const draft = finishDraft({
          source: "deepseek-harness",
          externalId,
          name: firstString(cfg.name, cfg.label) || "DeepSeek",
          baseUrl,
          apiStyle: endpoint.apiStyle,
          vendorHint: "deepseek",
          modelIds: effectiveModelIds,
          secretValue: secret,
          models: Array.isArray(rawModels)
            ? rawModels
                .map((entry) => bindingFromPiModel(entry))
                .filter((binding): binding is ModelBinding => binding !== null)
            : modelBindingsFromUnknown(rawModels, effectiveModelIds),
        });
        if (draft) drafts.push(draft);
      }
    }
  }

  return drafts;
}
