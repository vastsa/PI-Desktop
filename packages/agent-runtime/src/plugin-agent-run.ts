import type { Api, Context, ImageContent, Model } from "@earendil-works/pi-ai";
import {
  imageExceedsInlineDimensions, MAX_INLINE_IMAGE_BYTES, MAX_INLINED_IMAGE_HISTORY_BYTES, probeImageDimensions,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import { assistantContent, isRecord, orderToolArguments, toJsonValue, usageToPi } from "./agent-messages.js";
import { clampOutputToContext, estimateOutputCapInputTokens } from "./output-cap.js";
import { projectResponsesCallIds } from "./tool-call-dedupe.js";
import { pluginAgentCacheOptions, withoutConversationHeaders } from "./plugin-agent-cache.js";
import { isPluginAgentDenied, PluginAgentContextError, pluginAgentModelError, type PluginAgentError } from "./plugin-agent-errors.js";
import { pluginAgentRetryFetch } from "./plugin-agent-retry.js";
import {
  hasKnownPluginToolFailureOutcome, pluginToolBatchError, pluginToolErrorText, PluginToolFailureStreak,
  recoverablePluginToolError, trackPluginChatToolBatch, validatedPluginToolArguments, type PluginToolRecoveryCode,
} from "./plugin-agent-tools.js";
import { trackPluginAgentTurnUsage, type PluginAgentUsage } from "./plugin-agent-usage.js";
import {
  adapterAcceptsCustomFetch, buildProviderModel, copilotRequestHeaders, createProviderModels, providerRequestFetch,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import { mergeProviderHeaders, withProviderHeaders } from "./provider-headers.js";
import { requestThinkingLevel } from "./thinking-level.js";

export type { PluginAgentUsage } from "./plugin-agent-usage.js";

/** Only trusted host callbacks can mark a failed check before tool dispatch. */
export class PluginAgentHostCheckError extends Error {
  readonly code = "HOST_CHECK_FAILED";
}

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
  /** Host-owned fence before replaying a model request; does not drain messages. */
  beforeRetry?: () => Promise<void>;
  /** Called once at the model dispatch boundary for each admitted turn. */
  dispatched?: (turn: number) => void;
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
  recoveredToolErrors?: number;
  retryCount?: number;
  error?: PluginAgentError;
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
  if (!Array.isArray(attachments)) throw new PluginAgentContextError("IMAGE_UNSUPPORTED");
  if (attachments.length > 8) throw new PluginAgentContextError("IMAGE_TOO_LARGE");
  let totalBytes = 0;
  return Array.from(attachments, ({ mimeType, data }) => {
    const signature = IMAGE_SIGNATURES.get(mimeType);
    if (!signature || typeof data !== "string") throw new PluginAgentContextError("IMAGE_UNSUPPORTED");
    if (data.length > Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4) throw new PluginAgentContextError("IMAGE_TOO_LARGE");
    const bytes = Buffer.from(data, "base64");
    totalBytes += bytes.length;
    if (bytes.length > MAX_INLINE_IMAGE_BYTES || totalBytes > MAX_INLINED_IMAGE_HISTORY_BYTES) {
      throw new PluginAgentContextError("IMAGE_TOO_LARGE");
    }
    if (bytes.toString("base64") !== data || !bytes.toString("latin1", 0, signature.length).startsWith(signature)) {
      throw new PluginAgentContextError("IMAGE_UNSUPPORTED");
    }
    const dimensions = probeImageDimensions(bytes);
    if (!dimensions || dimensions.width < 1 || dimensions.height < 1) throw new PluginAgentContextError("IMAGE_UNSUPPORTED");
    if (imageExceedsInlineDimensions(dimensions)) throw new PluginAgentContextError("IMAGE_TOO_LARGE");
    return { type: "image", mimeType, data };
  });
}

function buildContext(input: PluginAgentRunInput, model: Model<Api>): Context {
  const images = attachmentContent(input.attachments ?? []);
  let lastUser = images.length ? input.messages.length - 1 : -1;
  while (lastUser >= 0 && input.messages[lastUser]?.role !== "user") lastUser--;
  if (images.length && (lastUser < 0 || !model.input.includes("image"))) {
    throw new PluginAgentContextError("IMAGE_UNSUPPORTED");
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
      if (!isRecord(schema)) throw new PluginAgentContextError("TOOL_INVALID_ARGUMENTS");
      return { name, description, parameters: orderToolArguments(schema) };
    }),
  };
}

/** Host-owned, stateless model/tool loop. No session or implicit tools. */
export async function runPluginAgent(input: PluginAgentRunInput): Promise<PluginAgentRunResult> {
  const { signal, maxTurns, maxTokens, beforeTurn, beforeRetry, dispatched, hasPending, onEvent } = input;
  let text = "";
  let turns = 0;
  let toolCalls = 0;
  let recoveredToolErrors = 0;
  let retryCount = 0;
  let spentTokens = 0;
  let pendingFollowUp = false;
  const usage: PluginAgentUsage = { inputTokens: 0, outputTokens: 0, incomplete: false };
  const finish = (stopReason: PluginAgentRunResult["stopReason"], error?: PluginAgentError): PluginAgentRunResult => ({
    text, stopReason: signal.aborted ? signal.reason === "timeout" ? "timeout" : "cancelled" : stopReason,
    turns, toolCalls, usage,
    ...(recoveredToolErrors ? { recoveredToolErrors } : {}),
    ...(retryCount ? { retryCount } : {}),
    ...(error ? { error } : {}),
  });
  const fail = (code: PluginAgentError["code"], stage: PluginAgentError["stage"], toolName?: string) =>
    finish(code === "PERMISSION_DENIED" ? "denied" : "failed", {
      code, stage, retryable: false, ...(turns ? { turn: turns } : {}), ...(toolName ? { toolName } : {}),
    });
  const toolFailure = (name: string) =>
    fail(hasKnownPluginToolFailureOutcome(name) ? "TOOL_EXECUTION_FAILED" : "TOOL_OUTCOME_UNKNOWN", "tool", name);
  let failureStage: PluginAgentError["stage"] = "setup";

  try {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 0) return finish("failed");
    if (maxTurns === 0) return finish("max_turns");
    if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 0)) return finish("failed");
    if (maxTokens === 0) return finish("max_tokens");
    const provider = input.provider;
    // Metadata (including auth scope and transport) belongs to the resolved model.
    if (provider.modelId !== input.modelId) return fail("MODEL_UNAVAILABLE", "setup");
    const model = buildProviderModel(provider);
    model.webSearch = undefined;
    model.headers = withoutConversationHeaders(model.headers);
    const models = createProviderModels(provider, model);
    failureStage = "context";
    const context = buildContext(input, model);
    const allowed = new Map(input.tools.map(tool => [tool.name, tool.execute]));
    if (allowed.size !== input.tools.length) return fail("TOOL_INVALID_ARGUMENTS", "validation");
    const schemas = new Map(context.tools?.map(tool => [tool.name, tool]));
    const cache = pluginAgentCacheOptions({ ...input, model });
    const seenCallIds = new Set<string>();
    const toolFailures = new PluginToolFailureStreak();
    const reasoning = input.thinkingLevel === undefined ? undefined : requestThinkingLevel(model, input.thinkingLevel);
    const minOutput = model.api === "openai-responses" || model.api === "openai-codex-responses" ? 16 : 1;
    const remainingOutput = (estimatedInput: number) => maxTokens === undefined
      ? Infinity : maxTokens - spentTokens - estimatedInput;

    failureStage = "model";
    while (turns < maxTurns) {
      signal.throwIfAborted();
      if (remainingOutput(0) < minOutput) return finish("max_tokens");
      if (beforeTurn) {
        let queued: string[];
        try {
          queued = await abortable(signal, () => beforeTurn(pendingFollowUp ? { text, turn: turns } : undefined));
        } catch (error) {
          if (signal.aborted) return finish("failed");
          return fail(isPluginAgentDenied(error) ? "PERMISSION_DENIED" : "HOST_CHECK_FAILED", "validation");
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
      const wireBatch = model.api === "openai-completions" ? trackPluginChatToolBatch(allowed) : undefined;
      let modelStatus: number | undefined;
      let terminalRateLimit = false;
      let retryFailure: "PERMISSION_DENIED" | "HOST_CHECK_FAILED" | undefined;
      const fetch = adapterAcceptsCustomFetch(model.api)
        ? pluginAgentRetryFetch(providerRequestFetch(model.api, undefined, provider.authKind), signal, async () => {
            try {
              await beforeRetry?.();
            } catch (error) {
              // The provider SDK may flatten the exception from the host fence.
              retryFailure = isPluginAgentDenied(error) ? "PERMISSION_DENIED" : "HOST_CHECK_FAILED";
              throw error;
            }
          }, () => { retryCount++; }, (status, terminal) => {
            modelStatus = status;
            terminalRateLimit = terminal === true;
          })
        : undefined;
      const options = withProviderHeaders({
        ...cache, signal, maxRetries: 0,
        maxTokens: outputCap,
        ...(requestReasoning !== undefined ? { reasoning: requestReasoning } : {}),
        fetch,
        onProviderStreamEvent: (event: unknown) => {
          turnUsage.observe(event);
          wireBatch?.observe(event);
        },
      }, mergeProviderHeaders(copilotRequestHeaders(provider, requestContext), withoutConversationHeaders(provider.headers)), model.api);
      const reply = await abortable(signal, async () => {
        onEvent?.({ type: "turn", turn: turns + 1 });
        signal.throwIfAborted();
        if (pendingFollowUp) text = "";
        pendingFollowUp = false;
        turns++;
        dispatched?.(turns);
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
      if (signal.aborted) return finish("failed");
      if (!reply || reply.stopReason === "error" || reply.stopReason === "aborted") {
        if (retryFailure) return fail(retryFailure, "model");
        return finish("failed", { ...pluginAgentModelError(reply, modelStatus, terminalRateLimit), ...(turns ? { turn: turns } : {}) });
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
      const rawBatchError = wireBatch?.error();
      const batchError = rawBatchError === "PERMISSION_DENIED" ? rawBatchError
        : pluginToolBatchError(calls, allowed, seenCallIds) ?? rawBatchError;
      if (batchError) return fail(batchError, "validation");
      // Never run a side-effecting tool when no turn remains to consume its result.
      if (turns === maxTurns) return finish("max_turns");
      context.messages.push(reply);
      if (maxTokens !== undefined && remainingOutput(estimateOutputCapInputTokens(context, model)) < minOutput) {
        return finish("max_tokens");
      }
      for (const call of calls) {
        const execute = allowed.get(call.name);
        const schema = schemas.get(call.name);
        if (!execute || !schema) return fail("PERMISSION_DENIED", "validation");
        signal.throwIfAborted();
        const args = validatedPluginToolArguments(schema, call);
        let failure: PluginToolRecoveryCode | undefined = args ? undefined : "TOOL_INVALID_ARGUMENTS";
        let result: string | undefined;
        if (args) {
          let started = false;
          try {
            result = await abortable(signal, () => {
              onEvent?.({ type: "tool", name: call.name, turn: turns });
              signal.throwIfAborted();
              started = true;
              toolCalls++;
              return execute(args, call.id);
            });
          } catch (error) {
            if (signal.aborted) return started ? toolFailure(call.name) : finish("failed");
            if (isPluginAgentDenied(error)) return fail("PERMISSION_DENIED", "tool", call.name);
            if (error instanceof PluginAgentHostCheckError) return fail(error.code, "tool", call.name);
            if (!started) return fail("TOOL_EXECUTION_FAILED", "tool", call.name);
            failure = recoverablePluginToolError(call.name, error);
            if (!failure) return toolFailure(call.name);
          }
          if (signal.aborted) return toolFailure(call.name);
        }
        if (failure) {
          // A parser failure has no canonical JSON; distinguish changed raw arguments internally.
          const repetitions = toolFailures.record(call.name, args ?? call.argumentsError ?? call.arguments, failure);
          if (repetitions >= 3) {
            return fail("TOOL_REPEATED_FAILURE", args ? "tool" : "validation", call.name);
          }
          result = pluginToolErrorText(failure, repetitions);
          recoveredToolErrors++;
        } else {
          if (typeof result !== "string") return toolFailure(call.name);
          toolFailures.reset();
        }
        seenCallIds.add(call.id);
        context.messages.push({
          role: "toolResult", toolCallId: call.id, toolName: call.name,
          content: [{ type: "text", text: result }], isError: failure !== undefined, timestamp: 0,
        });
      }
    }
    return finish("max_turns");
  } catch (error) {
    // Provider and tool exceptions can embed credentials or request details.
    if (signal.aborted) return finish("failed");
    if (error instanceof PluginAgentContextError) return fail(error.code, failureStage);
    return fail(failureStage === "setup" ? "MODEL_UNAVAILABLE" : "MODEL_RESPONSE_ERROR", failureStage);
  }
}
