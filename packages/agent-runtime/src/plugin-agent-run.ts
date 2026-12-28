import { validateToolArguments, type Api, type Context, type ImageContent, type Model } from "@earendil-works/pi-ai";
import {
  imageExceedsInlineDimensions, MAX_INLINE_IMAGE_BYTES, MAX_INLINED_IMAGE_HISTORY_BYTES, probeImageDimensions,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import { assistantContent, isRecord, orderToolArguments, toJsonValue, usageToPi } from "./agent-messages.js";
import { clampOutputToContext, estimateOutputCapInputTokens } from "./output-cap.js";
import { projectResponsesCallIds } from "./tool-call-dedupe.js";
import { pluginAgentCacheOptions, withoutConversationHeaders } from "./plugin-agent-cache.js";
import { trackPluginAgentTurnUsage, type PluginAgentUsage } from "./plugin-agent-usage.js";
import {
  buildProviderModel, copilotRequestHeaders, createProviderModels, providerRequestFetch,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import { mergeProviderHeaders, withProviderHeaders } from "./provider-headers.js";
import { requestThinkingLevel } from "./thinking-level.js";

export type { PluginAgentUsage } from "./plugin-agent-usage.js";

export type PluginAgentTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Host-owned callback that rechecks authorization and coordinates cancellation. */
  execute: (args: Record<string, unknown>, toolCallId: string) => Promise<string>;
};

export type PluginAgentRunEvent = { type: "text" | "tool" | "turn"; text?: string; name?: string; turn?: number };

export type PluginAgentRunInput = {
  provider: RuntimeProviderConfig;
  modelId: string;
  pluginId: string;
  /** Stable host profile identity; not a run ID or per-run workspace path. */
  profile: string;
  cacheKey?: string;
  agentId?: string;
  projectId?: string;
  system?: string;
  messages: { role: "user" | "assistant"; content: string }[];
  maxTurns: number;
  thinkingLevel?: ThinkingLevel;
  /** Cumulative token budget, including uncached input, output and cache activity. */
  maxTokens?: number;
  /** Host-owned cancellation/permission/pause check and pending user-message drain. */
  beforeTurn?: (completedReply?: { text: string; turn: number }) => Promise<string[]>;
  /** With beforeTurn, permit another turn after a terminal reply if messages are queued. */
  hasPending?: () => boolean;
  onEvent?: (event: PluginAgentRunEvent) => void;
  attachments?: { mimeType: string; data: string }[];
  signal: AbortSignal;
  tools: PluginAgentTool[];
};

export type PluginAgentRunResult = {
  text: string;
  stopReason: "completed" | "max_turns" | "max_tokens" | "timeout" | "denied" | "failed" | "cancelled";
  turns: number;
  toolCalls: number;
  usage: PluginAgentUsage;
};

function abortable<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    // Still observe rejection if a tool settles after the caller has left.
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const IMAGE_SIGNATURES = new Map([
  ["image/png", "\x89PNG\r\n\x1a\n"], ["image/jpeg", "\xff\xd8\xff"],
  ["image/gif", "GIF8"], ["image/webp", "RIFF"],
]);

function attachmentContent(attachments: NonNullable<PluginAgentRunInput["attachments"]>): ImageContent[] {
  if (!Array.isArray(attachments) || attachments.length > 8) throw new Error("Invalid plugin agent attachments");
  let totalBytes = 0;
  return Array.from(attachments, ({ mimeType, data }) => {
    const signature = IMAGE_SIGNATURES.get(mimeType);
    if (!signature || typeof data !== "string" || data.length > Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4) {
      throw new Error("Invalid plugin agent image");
    }
    const bytes = Buffer.from(data, "base64");
    totalBytes += bytes.length;
    if (bytes.length > MAX_INLINE_IMAGE_BYTES || totalBytes > MAX_INLINED_IMAGE_HISTORY_BYTES ||
      bytes.toString("base64") !== data || !bytes.toString("latin1", 0, signature.length).startsWith(signature)) {
      throw new Error("Invalid plugin agent image");
    }
    const dimensions = probeImageDimensions(bytes);
    if (!dimensions || dimensions.width < 1 || dimensions.height < 1 || imageExceedsInlineDimensions(dimensions)) {
      throw new Error("Invalid plugin agent image dimensions");
    }
    return { type: "image", mimeType, data };
  });
}

function callbackFailure(error: unknown): "denied" | "failed" {
  return isRecord(error) && error.code === "DENIED" ? "denied" : "failed";
}

function buildContext(input: PluginAgentRunInput, model: Model<Api>): Context {
  const images = attachmentContent(input.attachments ?? []);
  let lastUser = images.length ? input.messages.length - 1 : -1;
  while (lastUser >= 0 && input.messages[lastUser]?.role !== "user") lastUser--;
  if (images.length && (lastUser < 0 || !model.input.includes("image"))) {
    throw new Error("Plugin agent images require a user message and an image-capable model");
  }
  return {
    ...(input.system !== undefined ? { systemPrompt: input.system } : {}),
    messages: input.messages.map(({ role, content }, index) => role === "user"
      ? { role, content: index === lastUser ? [{ type: "text", text: content }, ...images] : content, timestamp: 0 }
      : {
          role, content: [{ type: "text", text: content }], timestamp: 0,
          api: model.api, provider: model.provider, model: model.id,
          stopReason: "stop", usage: usageToPi(undefined),
        }),
    tools: input.tools.map(({ name, description, parameters }) => {
      const schema = toJsonValue(parameters);
      if (!isRecord(schema)) throw new Error("Invalid tool schema");
      return { name, description, parameters: orderToolArguments(schema) };
    }),
  };
}

/** Host-owned, stateless model/tool loop. No session, automatic retries, or implicit tools. */
export async function runPluginAgent(input: PluginAgentRunInput): Promise<PluginAgentRunResult> {
  const { signal, maxTurns, maxTokens, beforeTurn, hasPending, onEvent } = input;
  let text = "";
  let turns = 0;
  let toolCalls = 0;
  let spentTokens = 0;
  let pendingFollowUp = false;
  const usage: PluginAgentUsage = { inputTokens: 0, outputTokens: 0, incomplete: false };
  const finish = (stopReason: PluginAgentRunResult["stopReason"]): PluginAgentRunResult => ({
    text, stopReason: signal.aborted ? signal.reason === "timeout" ? "timeout" : "cancelled" : stopReason,
    turns, toolCalls, usage,
  });

  try {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 0) return finish("failed");
    if (maxTurns === 0) return finish("max_turns");
    if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 0)) return finish("failed");
    if (maxTokens === 0) return finish("max_tokens");
    const provider = input.provider;
    // Metadata (including auth scope and transport) belongs to the resolved model.
    if (provider.modelId !== input.modelId) return finish("failed");
    const model = buildProviderModel(provider);
    model.webSearch = undefined;
    model.headers = withoutConversationHeaders(model.headers);
    const models = createProviderModels(provider, model);
    const context = buildContext(input, model);
    const allowed = new Map(input.tools.map(tool => [tool.name, tool.execute]));
    if (allowed.size !== input.tools.length) return finish("failed");
    const cache = pluginAgentCacheOptions({ ...input, model });
    const executedCallIds = new Set<string>();
    const reasoning = input.thinkingLevel === undefined ? undefined : requestThinkingLevel(model, input.thinkingLevel);
    const minOutput = model.api === "openai-responses" || model.api === "openai-codex-responses" ? 16 : 1;
    const remainingOutput = (estimatedInput: number) => maxTokens === undefined
      ? Infinity : maxTokens - spentTokens - estimatedInput;

    while (turns < maxTurns) {
      signal.throwIfAborted();
      if (remainingOutput(0) < minOutput) return finish("max_tokens");
      if (beforeTurn) {
        let queued: string[];
        try {
          queued = await abortable(signal, () => beforeTurn(pendingFollowUp ? { text, turn: turns } : undefined));
        } catch (error) {
          return finish(callbackFailure(error));
        }
        signal.throwIfAborted();
        if (!Array.isArray(queued)) return finish("failed");
        if (pendingFollowUp && !queued.length) return finish("completed");
        for (const content of queued) {
          if (typeof content !== "string") return finish("failed");
          context.messages.push({ role: "user", content, timestamp: 0 });
        }
      }
      const messages = projectResponsesCallIds(model.api, context.messages);
      const requestContext = messages === context.messages ? context : { ...context, messages };
      const estimatedInput = maxTokens === undefined ? 0 : estimateOutputCapInputTokens(requestContext, model);
      const remaining = remainingOutput(estimatedInput);
      if (remaining < minOutput) return finish("max_tokens");
      const contextOutput = clampOutputToContext(model, requestContext, undefined);
      const outputCap = Math.min(contextOutput, remaining);
      // Budget-based thinking adapters can add reasoning tokens to maxTokens.
      // Their model ceiling bounds the combined count; legacy Anthropic also
      // needs 1,024 thinking tokens plus room for the answer.
      const legacyThinking = (model.api === "anthropic-messages" &&
        !(model.compat && "forceAdaptiveThinking" in model.compat && model.compat.forceAdaptiveThinking)) ||
        model.api === "bedrock-converse-stream";
      const requestReasoning = maxTokens !== undefined && legacyThinking && outputCap < 2048 ? undefined : reasoning;
      const requestModel = maxTokens !== undefined && legacyThinking && requestReasoning
        ? { ...model, maxTokens: outputCap } : model;
      const turnUsage = trackPluginAgentTurnUsage(model.api);
      const options = withProviderHeaders({
        ...cache, signal, maxRetries: 0,
        maxTokens: outputCap,
        ...(requestReasoning !== undefined ? { reasoning: requestReasoning } : {}),
        fetch: providerRequestFetch(model.api, undefined, provider.authKind),
        onProviderStreamEvent: turnUsage.observe,
      }, mergeProviderHeaders(copilotRequestHeaders(provider, requestContext), withoutConversationHeaders(provider.headers)), model.api);
      const reply = await abortable(signal, async () => {
        onEvent?.({ type: "turn", turn: turns + 1 });
        signal.throwIfAborted();
        if (pendingFollowUp) text = "";
        pendingFollowUp = false;
        turns++;
        const stream = models.streamSimple(requestModel, requestContext, options);
        if (onEvent) {
          let observerFailed = false;
          for await (const event of stream) {
            if (signal.aborted) break;
            if (observerFailed || event.type !== "text_delta" || !event.delta) continue;
            try {
              onEvent({ type: "text", text: event.delta, turn: turns });
            } catch {
              // Drain the active response for usage, but never dispatch its tools.
              observerFailed = true;
            }
          }
          if (observerFailed) return undefined;
        }
        return stream.result();
      }).catch(() => undefined);
      // A rejected or aborted request can still have reported some usage.
      turnUsage.addTo(usage);
      if (signal.aborted || !reply || reply.stopReason === "error" || reply.stopReason === "aborted") {
        return finish("failed");
      }
      const visible = assistantContent(reply.content).text;
      if (visible) text = visible;
      if (reply.stopReason === "length") return finish("max_tokens");
      if (maxTokens !== undefined) {
        const estimatedOutput = estimateOutputCapInputTokens({ messages: [reply] }, model);
        spentTokens += turnUsage.countForBudget(reply.usage, estimatedInput, estimatedOutput);
        if (spentTokens >= maxTokens) {
          return finish("max_tokens");
        }
      }
      const calls = reply.content.filter(block => block.type === "toolCall");
      if (!calls.length) {
        if (reply.stopReason !== "stop") return finish("failed");
        if (!beforeTurn || !hasPending || !hasPending()) return finish("completed");
        if (turns === maxTurns) return finish("max_turns");
        context.messages.push(reply);
        pendingFollowUp = true;
        continue;
      }
      if (reply.stopReason !== "toolUse") return finish("failed");
      if (calls.some(call => !allowed.has(call.name))) return finish("denied");
      // Never run a side-effecting tool when no turn remains to consume its result.
      if (turns === maxTurns) return finish("max_turns");
      context.messages.push(reply);
      if (maxTokens !== undefined && remainingOutput(estimateOutputCapInputTokens(context, model)) < minOutput) {
        return finish("max_tokens");
      }
      const batchIds = new Set<string>();

      const prepared = calls.map(call => {
        if (executedCallIds.has(call.id) || batchIds.has(call.id)) throw new Error("Repeated plugin agent tool call");
        batchIds.add(call.id);
        const tool = context.tools?.find(entry => entry.name === call.name);
        if (!tool) throw new Error("Tool not declared");
        const args: unknown = validateToolArguments(tool, call);
        if (!isRecord(args)) throw new Error("Invalid tool arguments");
        return { call, args };
      });
      for (const { call, args } of prepared) {
        const execute = allowed.get(call.name);
        if (!execute) return finish("denied");
        let result: string;
        try {
          result = await abortable(signal, () => {
            onEvent?.({ type: "tool", name: call.name, turn: turns });
            signal.throwIfAborted();
            executedCallIds.add(call.id);
            toolCalls++;
            return execute(args, call.id);
          });
        } catch (error) {
          return finish(callbackFailure(error));
        }
        signal.throwIfAborted();
        if (typeof result !== "string") return finish("failed");
        context.messages.push({
          role: "toolResult", toolCallId: call.id, toolName: call.name,
          content: [{ type: "text", text: result }], isError: false, timestamp: 0,
        });
      }
    }
    return finish("max_turns");
  } catch {
    // Provider and tool exceptions can embed credentials or request details.
    return finish("failed");
  }
}
