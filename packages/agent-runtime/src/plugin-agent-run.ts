import { validateToolArguments, type Api, type Context, type Model } from "@earendil-works/pi-ai";
import { assistantContent, isRecord, orderToolArguments, toJsonValue, usageToPi } from "./agent-messages.js";
import { clampOutputToContext } from "./output-cap.js";
import { pluginAgentCacheOptions, withoutConversationHeaders } from "./plugin-agent-cache.js";
import { trackPluginAgentTurnUsage, type PluginAgentUsage } from "./plugin-agent-usage.js";
import {
  buildProviderModel, copilotRequestHeaders, createProviderModels, providerRequestFetch,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import { mergeProviderHeaders, withProviderHeaders } from "./provider-headers.js";

export type { PluginAgentUsage } from "./plugin-agent-usage.js";

export type PluginAgentTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Host-owned callback that rechecks authorization and coordinates cancellation. */
  execute: (args: Record<string, unknown>) => Promise<string>;
};

export type PluginAgentRunInput = {
  provider: RuntimeProviderConfig;
  modelId: string;
  pluginId: string;
  /** Stable host profile identity; not a run ID or per-run workspace path. */
  profile: string;
  cacheKey?: string;
  system?: string;
  messages: { role: "user" | "assistant"; content: string }[];
  maxTurns: number;
  signal: AbortSignal;
  tools: PluginAgentTool[];
};

export type PluginAgentRunResult = {
  text: string;
  stopReason: "completed" | "max_turns" | "timeout" | "denied" | "failed" | "cancelled";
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

function buildContext(input: PluginAgentRunInput, model: Model<Api>): Context {
  return {
    ...(input.system !== undefined ? { systemPrompt: input.system } : {}),
    messages: input.messages.map(({ role, content }) => role === "user"
      ? { role, content, timestamp: 0 }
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
  const { signal, maxTurns } = input;
  let text = "";
  let turns = 0;
  let toolCalls = 0;
  const usage: PluginAgentUsage = { inputTokens: 0, outputTokens: 0, incomplete: false };
  const finish = (stopReason: PluginAgentRunResult["stopReason"]): PluginAgentRunResult => ({
    text, stopReason: signal.aborted ? signal.reason === "timeout" ? "timeout" : "cancelled" : stopReason,
    turns, toolCalls, usage,
  });

  try {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 0) return finish("failed");
    if (maxTurns === 0) return finish("max_turns");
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

    while (turns < maxTurns) {
      signal.throwIfAborted();
      const turnUsage = trackPluginAgentTurnUsage(model.api);
      const options = withProviderHeaders({
        ...cache, signal, maxRetries: 0,
        maxTokens: clampOutputToContext(model, context, undefined),
        fetch: providerRequestFetch(model.api, undefined, provider.authKind),
        onProviderStreamEvent: turnUsage.observe,
      }, mergeProviderHeaders(copilotRequestHeaders(provider, context), withoutConversationHeaders(provider.headers)), model.api);
      const reply = await abortable(signal, async () => {
        turns++;
        return models.streamSimple(model, context, options).result();
      }).catch(() => undefined);
      // A rejected or aborted request can still have reported some usage.
      turnUsage.addTo(usage);
      if (signal.aborted || !reply || reply.stopReason === "error" || reply.stopReason === "aborted") {
        return finish("failed");
      }
      const visible = assistantContent(reply.content).text;
      if (visible) text = visible;
      const calls = reply.content.filter(block => block.type === "toolCall");
      if (!calls.length) return finish(reply.stopReason === "stop" ? "completed" : "failed");
      if (reply.stopReason !== "toolUse") return finish("failed");
      if (calls.some(call => !allowed.has(call.name))) return finish("denied");
      // Never run a side-effecting tool when no turn remains to consume its result.
      if (turns === maxTurns) return finish("max_turns");

      const prepared = calls.map(call => {
        const tool = context.tools?.find(entry => entry.name === call.name);
        if (!tool) throw new Error("Tool not declared");
        const args: unknown = validateToolArguments(tool, call);
        if (!isRecord(args)) throw new Error("Invalid tool arguments");
        return { call, args };
      });
      context.messages.push(reply);
      for (const { call, args } of prepared) {
        const execute = allowed.get(call.name);
        if (!execute) return finish("denied");
        let result: string;
        try {
          result = await abortable(signal, () => {
            toolCalls++;
            return execute(args);
          });
        } catch (error) {
          return finish(isRecord(error) && error.code === "DENIED" ? "denied" : "failed");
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
