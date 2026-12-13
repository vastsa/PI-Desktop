/**
 * Electron-main helpers for plugin models.list / session.getLlmContext /
 * agent.complete. Credentials stay in this process.
 */

import type { Context } from "@earendil-works/pi-ai";
import {
  completeOneShot,
  type RuntimeProviderConfig,
  PLUGIN_COMPLETE_DEFAULT_TAIL,
  pluginLlmContextFromTranscript,
  serializePluginLlmContext,
  readSessionHistoryPages,
} from "@pi-desktop/agent-runtime";
import type {
  PluginCompleteInput,
  PluginCompleteResult,
  PluginLlmContext,
  PluginModelInfo,
} from "@pi-desktop/plugin-sdk";
import type { AppSettings, ContextCompactionRecord, SessionDetail, ThinkingLevel, UiMessage } from "@pi-desktop/shared";
import { OAUTH_AUTH_KIND, THINKING_LEVELS } from "@pi-desktop/shared";
import type { PluginServicesDependencies } from "./services/plugin-services";

export function parsePluginModelKey(modelKey: string): { providerId: string; modelId: string } | null {
  const slash = modelKey.indexOf("/");
  if (slash <= 0 || slash === modelKey.length - 1) return null;
  return {
    providerId: modelKey.slice(0, slash),
    modelId: modelKey.slice(slash + 1),
  };
}

export function asPluginThinkingLevel(value: unknown): ThinkingLevel {
  return THINKING_LEVELS.includes(value as ThinkingLevel) ? (value as ThinkingLevel) : "off";
}

type ListedProvider = {
  id: string;
  name: string;
  enabled?: boolean;
  hasSecret?: boolean;
  hasOauth?: boolean;
  authKind?: string;
  supportsReasoning?: boolean;
  supportedThinkingLevels?: ThinkingLevel[];
  defaultModelId?: string;
  models?: Array<{
    id: string;
    alias?: string;
    availableForSubagents?: boolean;
    thinkingLevels?: ThinkingLevel[];
  }>;
};

export function listReadyPluginModels(
  providers: ListedProvider[],
  settings: Pick<AppSettings, "defaultProviderId" | "defaultModelId"> = {},
): PluginModelInfo[] {
  const models: PluginModelInfo[] = [];
  const enabled = providers.filter((provider) => provider.enabled !== false);
  const isReady = (provider: ListedProvider) =>
    provider.hasSecret === true || provider.hasOauth === true || provider.authKind === "none";
  // Match session launch fallback order without advertising an unavailable default.
  const defaultProvider = enabled.find((provider) => provider.id === settings.defaultProviderId)
    ?? enabled.find(isReady)
    ?? enabled[0];
  const defaultModelId = (defaultProvider?.id === settings.defaultProviderId ? settings.defaultModelId : undefined)
    || defaultProvider?.models?.[0]?.id
    || defaultProvider?.defaultModelId;
  let defaultAssigned = false;
  for (const provider of enabled) {
    if (!isReady(provider)) continue;
    const bindings: NonNullable<ListedProvider["models"]> =
      provider.models?.length
        ? provider.models
        : provider.defaultModelId
          ? [{ id: provider.defaultModelId }]
          : [];
    for (const binding of bindings) {
      const modelId = String(binding.id ?? "").trim();
      if (!modelId) continue;
      const thinkingLevels =
        binding.thinkingLevels
          ? [...binding.thinkingLevels]
          : [...(provider.supportedThinkingLevels ?? ["off"])];
      const isDefault = !defaultAssigned && provider.id === defaultProvider?.id && modelId === defaultModelId;
      if (isDefault) defaultAssigned = true;
      models.push({
        key: `${provider.id}/${modelId}`,
        providerId: provider.id,
        providerName: provider.name,
        modelId,
        label: `${modelId} (${provider.name})`,
        ...(binding.alias?.trim() ? { alias: binding.alias.trim() } : {}),
        availableForSubagents: binding.availableForSubagents === true,
        isDefault,
        supportsReasoning:
          thinkingLevels.some((level) => level !== "off") ||
          (binding.thinkingLevels === undefined && provider.supportsReasoning === true),
        thinkingLevels,
      });
    }
  }
  return models;
}

export function pluginSessionContextFromSession(
  sessionId: string,
  session: {
    messages?: UiMessage[];
    compaction?: ContextCompactionRecord;
    providerId?: string;
    modelId?: string;
    thinkingLevel?: string;
  } | null | undefined,
  stripToolName?: string,
): PluginLlmContext {
  const projected = pluginLlmContextFromTranscript(session?.messages ?? [], {
    compaction: session?.compaction,
    stripToolName,
  });
  const modelKey =
    session?.providerId && session?.modelId
      ? `${session.providerId}/${session.modelId}`
      : null;
  return {
    sessionId,
    modelKey,
    ...(session?.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
    messages: projected.messages,
    truncated: projected.truncated,
  };
}

export function pluginCompleteContext(input: PluginCompleteInput & {
  sessionContext?: PluginLlmContext;
}): Context {
  const parts: Array<{ role: "user"; content: string; timestamp: number }> = [];
  if (input.includeSessionContext && input.sessionContext) {
    const serialized = serializePluginLlmContext(input.sessionContext.messages);
    if (serialized.trim()) {
      parts.push({ role: "user", content: serialized, timestamp: Date.now() });
    }
  }
  for (const message of input.messages ?? []) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const content = String(message.content ?? "").trim();
    if (!content) continue;
    parts.push({
      role: "user",
      content: message.role === "assistant" ? `### Assistant\n${content}` : content,
      timestamp: Date.now(),
    });
  }
  if (parts.length === 0) {
    parts.push({
      role: "user",
      content: PLUGIN_COMPLETE_DEFAULT_TAIL,
      timestamp: Date.now(),
    });
  } else if (input.includeSessionContext && (input.messages?.length ?? 0) === 0) {
    parts.push({
      role: "user",
      content: PLUGIN_COMPLETE_DEFAULT_TAIL,
      timestamp: Date.now(),
    });
  }
  return {
    systemPrompt: input.system?.trim() || undefined,
    messages: parts,
  };
}

type PluginContextHost = Pick<NonNullable<ReturnType<PluginServicesDependencies["getHost"]>>, "call">;

export async function readPluginSessionContext(
  host: PluginContextHost,
  sessionId: string,
  stripToolName?: string,
  signal?: AbortSignal,
  metadata?: Partial<SessionDetail> | null,
): Promise<PluginLlmContext> {
  const session = metadata === undefined
    ? (await host.call<{ session: Partial<SessionDetail> | null }>("session.getMetadata", { id: sessionId })).session
    : metadata;
  if (!session) return pluginSessionContextFromSession(sessionId, null, stripToolName);
  const pages = await readSessionHistoryPages({
    call: async <T>(method: string, params: Parameters<Parameters<typeof readSessionHistoryPages>[0]["call"]>[1]) => {
      signal?.throwIfAborted();
      const result = await host.call<T>(method, params);
      signal?.throwIfAborted();
      return result;
    },
  }, sessionId);
  return pluginSessionContextFromSession(sessionId, pages && {
    ...session, messages: pages.history, compaction: pages.compaction,
  }, stripToolName);
}

export function createPluginCompletion({ getHost, resolveAgentRuntimeLaunch, vendorOAuth }: Pick<
  PluginServicesDependencies, "getHost" | "resolveAgentRuntimeLaunch" | "vendorOAuth"
>, complete = completeOneShot) {
  return async (input: PluginCompleteInput & {
    sessionId?: string;
    stripToolName?: string;
    signal?: AbortSignal;
  }): Promise<PluginCompleteResult> => {
    const host = getHost();
    if (!host) throw Object.assign(new Error("host unavailable"), { code: "UNSUPPORTED" });
    const parsed = parsePluginModelKey(input.modelKey);
    if (!parsed) {
      throw Object.assign(new Error("modelKey must be providerId/modelId"), { code: "INVALID_ARGUMENT" });
    }
    const settings = await host.call<AppSettings>("settings.get");
    const launchSessionId = input.sessionId || `plugin-complete:${crypto.randomUUID()}`;
    const session = input.sessionId
      ? (await host.call<{ session: Partial<SessionDetail> | null }>("session.getMetadata", { id: input.sessionId })).session
      : null;
    const launch = await resolveAgentRuntimeLaunch(launchSessionId, session ?? {}, settings, {
      mode: "agent", providerId: parsed.providerId, modelId: parsed.modelId,
      thinkingLevel: asPluginThinkingLevel(input.thinkingLevel),
    });
    const runtimeProvider: RuntimeProviderConfig = {
      ...launch.sidecarParams.provider,
      ...(launch.sidecarParams.provider.authKind === OAUTH_AUTH_KIND
        ? { resolveAuth: () => vendorOAuth.resolveAuth(launch.providerId) }
        : {}),
    };
    const sessionContext = input.includeSessionContext && input.sessionId
      ? await readPluginSessionContext(host, input.sessionId, input.stripToolName, input.signal, session)
      : undefined;
    const result = await complete(
      runtimeProvider,
      pluginCompleteContext({ ...input, sessionContext }),
      launch.sidecarParams.thinkingLevel,
      { signal: input.signal, sessionId: launchSessionId, emptyErrorCode: "INVALID_ARGUMENT", emptyErrorMessage: "The model returned no text." },
    );
    return {
      text: result.text, modelKey: `${launch.providerId}/${launch.modelId}`,
      thinkingLevel: launch.sidecarParams.thinkingLevel, usage: result.usage,
    };
  };
}
