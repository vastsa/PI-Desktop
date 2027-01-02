import { RacpError } from "@pi-desktop/agent-host";
import { lookupBuiltinModelConfig, type ModelConfig } from "@pi-desktop/agent-runtime";
import { resolveProviderEndpoint, type HostRpc } from "@pi-desktop/host-runtime";
import {
  CATALOG_DEFAULT_CONTEXT_WINDOW,
  CATALOG_DEFAULT_MAX_TOKENS,
  ErrorCodes,
  OAUTH_AUTH_KIND,
  inferEndpointProfile,
  modelWireIdsEqual,
  normalizeApiStyle,
  type ModelBinding,
  type ModelInfo,
  type ProviderPublic,
  type RacpModelList,
  type RacpParams,
  type RacpResult,
} from "@pi-desktop/shared";

import { hostError } from "./host-operations.js";
import {
  probeDiscoveryCandidates,
  probeProviderEndpoint,
  type FetchLike,
} from "./model-discovery.js";

const CONNECTION_TEST_TIMEOUT_MS = 8_000;

export type { FetchLike } from "./model-discovery.js";

export type AiuoProviderOperationsDeps = {
  getHost: () => HostRpc | null;
  changed(topic: "provider"): void;
  fetchFn?: FetchLike;
  log?: (level: "warn", message: string, data?: Record<string, unknown>) => void;
};

export function scrubSecrets<T>(value: T, secrets: readonly (string | undefined)[]): T {
  const active: string[] = [];
  for (const secret of secrets) {
    if (!secret) continue;
    active.push(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) active.push(encoded);
  }
  if (active.length === 0) return value;
  if (typeof value === "string") {
    return active.reduce<string>((text, secret) => text.replaceAll(secret, "***"), value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => scrubSecrets(entry, active)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, scrubSecrets(entry, active)]),
    ) as T;
  }
  return value;
}

function modelInfoFromEntry(
  entry: {
    modelId: string;
    displayName?: string;
    contextWindow?: number;
    maxTokens?: number;
    source?: "bundled" | "discovered" | "user";
    discoveryState?: ModelInfo["discoveryState"];
    capabilities?: ModelInfo["capabilities"];
    reasoning?: boolean;
    supportedThinkingLevels?: ModelInfo["supportedThinkingLevels"];
    modalities?: ModelInfo["modalities"];
  },
  providerId: string,
): ModelInfo {
  return {
    modelId: entry.modelId,
    displayName: entry.displayName?.trim() || entry.modelId,
    providerId,
    contextWindow: entry.contextWindow ?? CATALOG_DEFAULT_CONTEXT_WINDOW,
    maxTokens: entry.maxTokens ?? CATALOG_DEFAULT_MAX_TOKENS,
    modalities: entry.modalities ?? { input: ["text"], output: ["text"] },
    reasoning: entry.reasoning ?? false,
    capabilities: entry.capabilities ?? ["text"],
    supportedThinkingLevels: entry.supportedThinkingLevels ?? [],
    source: entry.source ?? "discovered",
    ...(entry.discoveryState ? { discoveryState: entry.discoveryState } : {}),
  };
}

function modelInfoFromCatalogConfig(
  modelId: string,
  config: ModelConfig,
  providerId: string,
  source: "bundled" | "discovered" = "bundled",
  overrides?: { displayName?: string; contextWindow?: number; maxTokens?: number; discoveryState?: ModelInfo["discoveryState"] },
): ModelInfo {
  const inputModalities = config.modalities?.input?.length ? [...config.modalities.input] : [...config.input];
  const outputModalities = config.modalities?.output?.length ? [...config.modalities.output] : (["text"] as const);
  const capabilities: ModelInfo["capabilities"] = ["text"];
  if (config.reasoning) capabilities.push("reasoning");
  if (inputModalities.includes("image")) capabilities.push("vision");
  if (inputModalities.includes("pdf")) capabilities.push("pdf");
  return {
    modelId,
    displayName: overrides?.displayName?.trim() || config.name?.trim() || modelId,
    providerId,
    contextWindow: overrides?.contextWindow ?? config.contextWindow ?? CATALOG_DEFAULT_CONTEXT_WINDOW,
    maxTokens: overrides?.maxTokens ?? config.maxTokens ?? CATALOG_DEFAULT_MAX_TOKENS,
    modalities: { input: inputModalities, output: [...outputModalities] },
    reasoning: Boolean(config.reasoning),
    capabilities,
    supportedThinkingLevels: [...(config.supportedThinkingLevels ?? [])],
    source,
    ...(overrides?.discoveryState ? { discoveryState: overrides.discoveryState } : {}),
  };
}

function modelInfoFromBinding(binding: ModelBinding, providerId: string): ModelInfo {
  const reasoning =
    (binding.thinkingLevels?.length ?? 0) > 0 &&
    binding.thinkingLevels.some((level) => level !== "off");
  const capabilities: ModelInfo["capabilities"] = ["text"];
  if (reasoning) capabilities.push("reasoning");
  if (binding.supportsImages === true) capabilities.push("vision");
  if (binding.supportsDocuments === true) capabilities.push("pdf");
  const inputModalities: Array<"text" | "image" | "pdf"> = ["text"];
  if (binding.supportsImages === true) inputModalities.push("image");
  if (binding.supportsDocuments === true) inputModalities.push("pdf");
  return {
    modelId: binding.id,
    displayName: binding.alias?.trim() || binding.id,
    providerId,
    contextWindow: binding.contextWindow || CATALOG_DEFAULT_CONTEXT_WINDOW,
    maxTokens: binding.maxTokens || CATALOG_DEFAULT_MAX_TOKENS,
    modalities: { input: inputModalities, output: ["text"] },
    reasoning,
    capabilities,
    supportedThinkingLevels: binding.thinkingLevels ?? [],
    source: "user",
  };
}

function firstModelIdOf(provider: Pick<ProviderPublic, "models" | "defaultModelId">): string | undefined {
  return (
    provider.models?.find((binding) => binding.id.trim())?.id.trim() ||
    provider.defaultModelId?.trim() ||
    undefined
  );
}

function isRunnableHeadlessProvider(provider: ProviderPublic): boolean {
  return (
    provider.enabled === true &&
    provider.authKind !== OAUTH_AUTH_KIND &&
    (provider.hasSecret === true || provider.authKind === "none") &&
    Boolean(firstModelIdOf(provider))
  );
}

function providerServesModel(provider: ProviderPublic, modelId: string): boolean {
  if (provider.models?.length) {
    return provider.models.some((binding) => modelWireIdsEqual(binding.id, modelId));
  }
  return Boolean(provider.defaultModelId && modelWireIdsEqual(provider.defaultModelId, modelId));
}

/**
 * Promote `candidate` to the default model on a headless Host when no current
 * default resolves to a runnable provider+model (for example, on a fresh
 * standalone `aiuo-host`, which does not expose `setting/set`).
 */
export async function ensureDefaultModelForProvider(
  host: HostRpc,
  candidate: ProviderPublic | null | undefined,
  log?: (level: "warn", message: string, data?: Record<string, unknown>) => void,
): Promise<void> {
  if (!candidate || !isRunnableHeadlessProvider(candidate)) return;
  const firstModelId = firstModelIdOf(candidate);
  if (!firstModelId) return;
  try {
    const [settings, { providers }] = await Promise.all([
      host.call<{ defaultProviderId?: string | null; defaultModelId?: string | null }>(
        "settings.get",
        {},
      ),
      host.call<{ providers: ProviderPublic[] }>("providers.list", { includeDisabled: false }),
    ]);
    const currentProviderId = settings.defaultProviderId?.trim();
    const currentModelId = settings.defaultModelId?.trim();
    const currentProvider = currentProviderId
      ? providers.find((provider) => provider.id === currentProviderId)
      : undefined;
    if (
      currentProvider &&
      currentModelId &&
      isRunnableHeadlessProvider(currentProvider) &&
      providerServesModel(currentProvider, currentModelId)
    ) {
      return;
    }
    await host.call("settings.set", {
      defaultProviderId: candidate.id,
      defaultModelId: firstModelId,
    });
  } catch (error) {
    log?.("warn", "auto-default model update failed", {
      providerId: candidate.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function createAiuoProviderOperations({
  getHost,
  changed,
  fetchFn = globalThis.fetch.bind(globalThis),
  log,
}: AiuoProviderOperationsDeps) {
  const requireHost = (): HostRpc => {
    const host = getHost();
    if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host-core is not running", { retriable: true });
    return host;
  };
  const call = <T>(method: string, params: object = {}): Promise<T> =>
    requireHost().call<T>(method, params as Record<string, unknown>).catch(hostError);

  return {
    async "provider/setModelContextPercent"(
      input: RacpParams<"provider/setModelContextPercent">,
    ): Promise<RacpResult<"provider/setModelContextPercent">> {
      const providerId = input.providerId.trim();
      const modelId = input.modelId.trim();
      if (!providerId || !modelId || !Number.isInteger(input.percent) || input.percent < 1 || input.percent > 100) {
        throw new RacpError("INVALID_ARGUMENT", "Invalid model context preference");
      }
      const result = await call<{ provider: ProviderPublic }>("providers.setModelContextPercent", {
        providerId,
        modelId,
        percent: input.percent,
      });
      changed("provider");
      return result;
    },

    async "provider/testConnection"(
      { id }: RacpParams<"provider/testConnection">,
    ): Promise<RacpResult<"provider/testConnection">> {
      const local = await call<{ ok: boolean; message?: string }>("providers.testConnection", { id });
      if (!local.ok) return { ...local, network: "skipped" };
      const { provider } = await call<{ provider?: ProviderPublic | null }>("providers.get", { id });
      if (!provider) return { ok: false, network: "skipped", message: "Provider not found" };
      if (provider.authKind === OAUTH_AUTH_KIND) {
        return {
          ok: false,
          network: "failed",
          errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
          message: "Vendor account sign-in is not available on a headless host; configure an API key provider",
        };
      }
      const endpoint = resolveProviderEndpoint(provider);
      if (!endpoint.baseUrl) return { ...local, network: "skipped" };
      const apiKey =
        provider.authKind === "none"
          ? ""
          : (await call<{ value?: string }>("providers.getSecret", { id })).value ?? "";
      const profile = inferEndpointProfile({
        baseUrl: endpoint.baseUrl,
        apiStyle: endpoint.apiStyle ? normalizeApiStyle(endpoint.apiStyle) : undefined,
        explicitApiStyle: Boolean(endpoint.apiStyle),
        providerKey: provider.vendorKey,
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CONNECTION_TEST_TIMEOUT_MS);
      const targets =
        profile && profile.candidates.length > 0
          ? profile.candidates.map((candidate) => ({
              baseUrl: candidate.baseUrl,
              discoveryStyle: candidate.discoveryStyle,
            }))
          : [{ baseUrl: profile?.effectiveBaseUrl ?? endpoint.baseUrl, discoveryStyle: profile?.discoveryStyle }];
      try {
        let lastError: unknown;
        for (let index = 0; index < targets.length; index += 1) {
          const target = targets[index]!;
          try {
            const probe = await probeProviderEndpoint(fetchFn, {
              baseUrl: target.baseUrl,
              apiKey,
              apiStyle: endpoint.apiStyle,
              discoveryStyle: target.discoveryStyle,
              headers: provider.headers,
              allowOrigin: profile?.origin,
              signal: controller.signal,
            });
            return { ok: true, network: "ok", status: probe.status };
          } catch (error) {
            lastError = error;
            const status = (error as { status?: unknown }).status;
            const hasMore = index + 1 < targets.length;
            if ((status === 404 || status === 405) && hasMore) continue;
            throw error;
          }
        }
        throw lastError;
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        if (status === 401 || status === 403) {
          return { ok: false, network: "failed", status, errorCode: ErrorCodes.PROVIDER_UNAUTHORIZED };
        }
        if (status === 429) {
          return { ok: false, network: "failed", status, errorCode: ErrorCodes.PROVIDER_RATE_LIMITED };
        }
        if (typeof status === "number") {
          return { ok: false, network: "failed", status };
        }
        return {
          ok: false,
          network: "failed",
          errorCode: ErrorCodes.TIMEOUT,
          message: scrubSecrets(error instanceof Error ? error.message : String(error), [apiKey]),
        };
      } finally {
        clearTimeout(timer);
      }
    },

    async "provider/listModels"(
      input: RacpParams<"provider/listModels">,
    ): Promise<RacpModelList> {
      const secrets: Array<string | undefined> = [input.apiKey];
      try {
        const provider = input.providerId
          ? (await call<{ provider?: ProviderPublic | null }>("providers.get", { id: input.providerId }))
              .provider ?? undefined
          : undefined;
        const rawBaseUrl = (input.baseUrl ?? provider?.baseUrl ?? "").trim();
        const rawApiStyle = input.apiStyle ?? provider?.apiStyle;
        const endpoint = resolveProviderEndpoint({
          vendorKey: provider?.vendorKey,
          baseUrl: rawBaseUrl || undefined,
          apiStyle: rawApiStyle,
        });
        const baseUrl = endpoint.baseUrl ?? "";
        const apiStyle = endpoint.apiStyle ?? "chat_completions";
        const providerId = provider?.id ?? "";

        const usesSavedDiscoveryEndpoint =
          Boolean(provider) &&
          rawBaseUrl.replace(/\/+$/, "") === (provider?.baseUrl ?? "").trim().replace(/\/+$/, "") &&
          (input.apiStyle ?? provider?.apiStyle ?? "chat_completions") ===
            (provider?.apiStyle ?? "chat_completions");

        const cachedModels =
          provider && (input.source === "cache" || usesSavedDiscoveryEndpoint)
            ? (await call<{ models?: ModelInfo[] }>("providers.listModels", { providerId: provider.id }))
                .models ?? []
            : [];

        const withConfiguredBindings = (discovered: readonly ModelInfo[]): ModelInfo[] => {
          if (!provider?.models?.length) return [...discovered];
          const seen = new Set(discovered.map((model) => model.modelId.trim().toLowerCase()));
          const extra = provider.models
            .filter((binding) => !seen.has(binding.id.trim().toLowerCase()))
            .map((binding) => modelInfoFromBinding(binding, provider.id));
          return [...discovered, ...extra];
        };

        if (input.source === "cache" && provider) {
          const cachedById = new Map<string, ModelInfo>(
            cachedModels.map((model) => [
              model.modelId.trim().toLowerCase(),
              modelInfoFromEntry(model, provider.id),
            ]),
          );
          for (const binding of provider.models ?? []) {
            const key = binding.id.trim().toLowerCase();
            if (!cachedById.has(key)) cachedById.set(key, modelInfoFromBinding(binding, provider.id));
          }
          if (cachedById.size > 0) return { models: [...cachedById.values()], source: "cache" };
          const fallbackId = provider.defaultModelId?.trim();
          return {
            models: fallbackId ? [modelInfoFromEntry({ modelId: fallbackId, source: "user" }, provider.id)] : [],
            source: "fallback",
          };
        }

        let apiKey = input.apiKey ?? "";
        if (!apiKey && provider && provider.authKind !== "none" && provider.authKind !== OAUTH_AUTH_KIND) {
          apiKey = (await call<{ value?: string }>("providers.getSecret", { id: provider.id })).value ?? "";
          secrets.push(apiKey);
        }

        let discoveryError: string | undefined;
        if (baseUrl) {
          const profile = inferEndpointProfile({
            baseUrl,
            apiStyle: normalizeApiStyle(apiStyle),
            explicitApiStyle: Boolean(input.apiStyle?.trim() || provider?.apiStyle?.trim()),
            providerKey: provider?.vendorKey,
            providerApiStyle: endpoint.apiStyle ? normalizeApiStyle(endpoint.apiStyle) : undefined,
          });
          if (profile) {
            const sweep = await probeDiscoveryCandidates(fetchFn, {
              origin: profile.origin,
              candidates: profile.candidates,
              apiKey,
              headers: input.headers ?? provider?.headers,
            });
            if (sweep.outcome) {
              const discovered = sweep.outcome.models.map((model) => {
                const catalog = lookupBuiltinModelConfig({ vendorKey: provider?.vendorKey, baseUrl }, model.modelId);
                return catalog
                  ? modelInfoFromCatalogConfig(model.modelId, catalog, providerId, "discovered", {
                      displayName: model.displayName,
                      contextWindow: model.contextWindow,
                      maxTokens: model.maxTokens,
                      discoveryState: "published",
                    })
                  : modelInfoFromEntry({ ...model, source: "discovered", discoveryState: "published" }, providerId);
              });
              if (provider && usesSavedDiscoveryEndpoint) {
                try {
                  await call("providers.cacheModels", {
                    providerId: provider.id,
                    endpoint: { baseUrl: provider.baseUrl ?? "", apiStyle: provider.apiStyle ?? "" },
                    models: discovered.map((model, index) => ({
                      ...model,
                      reportedContextWindow: sweep.outcome!.models[index]?.contextWindow,
                    })),
                    complete: sweep.outcome.complete,
                  });
                } catch (error) {
                  log?.("warn", "model cache update failed", {
                    providerId: provider.id,
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              }
              return scrubSecrets(
                {
                  models: withConfiguredBindings(discovered),
                  source: "remote",
                  effectiveBaseUrl: sweep.outcome.effectiveBaseUrl,
                  discoveryStyle: sweep.outcome.discoveryStyle,
                  ...(sweep.outcome.apiStyleHint ? { apiStyleHint: sweep.outcome.apiStyleHint } : {}),
                  evidence: sweep.outcome.evidenceType,
                },
                secrets,
              );
            }
            const failed = sweep.attempts.filter((attempt) => attempt.error);
            if (failed.length > 0) {
              discoveryError = failed.map((attempt) => `${attempt.baseUrl}: ${attempt.error}`).join("; ");
            }
          }
        }

        const fallback = provider
          ? withConfiguredBindings(cachedModels.map((model) => modelInfoFromEntry(model, provider.id)))
          : [];
        return scrubSecrets(
          {
            models: fallback,
            source: "fallback",
            ...(discoveryError ? { error: discoveryError } : {}),
          },
          secrets,
        );
      } catch (error) {
        const racp =
          error instanceof RacpError
            ? error
            : new RacpError("INTERNAL", error instanceof Error ? error.message : String(error));
        throw new RacpError(racp.code, scrubSecrets(racp.message, secrets), {
          retriable: racp.retriable,
          details: scrubSecrets(racp.details, secrets),
        });
      }
    },

    async "provider/lookupModel"(
      input: RacpParams<"provider/lookupModel">,
    ): Promise<RacpResult<"provider/lookupModel">> {
      const modelId = input.modelId.trim();
      if (!modelId) return { info: null };
      const providerId = input.providerId ?? "";
      let provider: ProviderPublic | null | undefined;
      if (providerId) {
        const [{ models = [] }, detail] = await Promise.all([
          call<{ models?: ModelInfo[] }>("providers.listModels", { providerId }),
          call<{ provider?: ProviderPublic | null }>("providers.get", { id: providerId }),
        ]);
        provider = detail.provider;
        const cached = models.find((model) => modelWireIdsEqual(model.modelId, modelId));
        if (cached) return { info: modelInfoFromEntry(cached, providerId) };
        const binding = provider?.models?.find((item) => modelWireIdsEqual(item.id, modelId));
        if (binding) return { info: modelInfoFromBinding(binding, providerId) };
      }
      const catalog = lookupBuiltinModelConfig(
        { vendorKey: input.vendorKey ?? provider?.vendorKey, baseUrl: input.baseUrl ?? provider?.baseUrl },
        modelId,
      );
      return { info: catalog ? modelInfoFromCatalogConfig(modelId, catalog, providerId, "bundled") : null };
    },
  };
}
