import { createHash } from "node:crypto";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { canonicalEndpointUrl } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { providerUsesSessionAffinity } from "./session-affinity.js";

const CONVERSATION_HEADERS = new Set([
  "session-id", "session_id", "x-session-id", "x-session-affinity", "x-opencode-session",
]);

export function withoutConversationHeaders(headers: Record<string, string> | undefined) {
  return headers && Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !CONVERSATION_HEADERS.has(name.toLowerCase()),
  ));
}

/** Route only: no credentials, run IDs, temporary paths, or chat IDs. */
function cacheGroup(input: {
  pluginId: string;
  profile: string;
  cacheKey?: string;
  agentId?: string;
  projectId?: string;
  provider: RuntimeProviderConfig;
  model: Model<Api>;
}): string {
  const { provider, model } = input;
  return `pa1_${createHash("sha256").update(JSON.stringify([
    input.pluginId, input.profile, provider.id, provider.vendorKey ?? null,
    model.api, canonicalEndpointUrl(model.baseUrl), model.id, input.cacheKey ?? null,
    ...(input.agentId !== undefined || input.projectId !== undefined
      ? [input.agentId ?? null, input.projectId ?? null] : []),
  ])).digest("base64url")}`;
}

/** Keep the adapter's message cache breakpoint at the same place on replay. */
function pinMessageCacheBreakpoint() {
  let initial = true;
  let breakpoint: { message: number; block: number; control: unknown } | undefined;
  return (body: Record<string, unknown>) => {
    if (!Array.isArray(body.messages)) return;
    body.messages.forEach((message: unknown, index: number) => {
      if (!isRecord(message)) return;
      if (!initial && breakpoint?.message === index && typeof message.content === "string") {
        message.content = [{ type: "text", text: message.content }];
      }
      if (!Array.isArray(message.content)) return;
      message.content.forEach((block: unknown, offset: number) => {
        if (!isRecord(block)) return;
        if (initial && block.cache_control !== undefined) {
          breakpoint = { message: index, block: offset, control: block.cache_control };
        } else if (!initial && breakpoint?.message === index && breakpoint.block === offset) {
          block.cache_control = breakpoint.control;
        } else if (!initial) {
          delete block.cache_control;
        }
      });
    });
    initial = false;
  };
}

export function pluginAgentCacheOptions(input: Parameters<typeof cacheGroup>[0]): SimpleStreamOptions {
  const { provider, model } = input;
  const retention = process.env.PI_CACHE_RETENTION;
  const enabled = retention !== "none";
  const openAI = model.api === "openai-completions" || model.api === "openai-responses";
  const codex = model.api === "openai-codex-responses";
  const custom = providerUsesSessionAffinity(provider, model.api, model.baseUrl);
  const hostname = new URL(model.baseUrl).hostname;
  const compat: Record<string, unknown> = model.compat && isRecord(model.compat) ? model.compat : {};
  // Do not use options.sessionId: even when it populates the same cache body
  // field, adapters may also emit conversation headers or reuse a connection.
  const affinity = enabled && custom && compat.sendSessionAffinityHeaders !== false &&
    compat.sessionAffinityFormat !== "openrouter";
  const bodyKey = enabled && (openAI || codex) && compat.promptCacheKeyMode !== "disabled" &&
    (compat.promptCacheKeyMode === "enabled" || custom || hostname === "api.openai.com" ||
      (codex && hostname === "chatgpt.com"));
  const key = affinity || bodyKey ? cacheGroup(input) : undefined;
  const pinBreakpoint = pinMessageCacheBreakpoint();
  return {
    transport: "sse",
    cacheRetention: !enabled ? "none" : retention === "long" ? "long" : "short",
    ...(affinity && key ? { headers: { "x-session-affinity": key } } : {}),
    onPayload: (payload) => {
      if (!isRecord(payload)) return;
      if (model.api === "anthropic-messages" || compat.cacheControlFormat === "anthropic") {
        pinBreakpoint(payload);
      }
      if (!openAI && !codex) return;
      // These fields can also be supplied indirectly via model sampling params.
      delete payload.conversation;
      delete payload.previous_response_id;
      delete payload.session_id;
      delete payload.prompt_cache_key;
      if (!enabled) {
        delete payload.prompt_cache_retention;
        // Preserve an adapter-provided opt-out (e.g. Responses mode: "off").
        if (!isRecord(payload.prompt_cache_options) || payload.prompt_cache_options.mode !== "off") {
          delete payload.prompt_cache_options;
        }
      }
      if ("store" in payload) payload.store = false;
      if (bodyKey) payload.prompt_cache_key = key;
    },
  };
}
