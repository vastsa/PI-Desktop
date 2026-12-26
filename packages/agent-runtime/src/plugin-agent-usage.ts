import type { Api, Usage } from "@earendil-works/pi-ai";
import { isRecord } from "./agent-messages.js";

export type PluginAgentUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  incomplete: boolean;
};

type Counts = Partial<Omit<PluginAgentUsage, "incomplete">> & { reasoningTokens?: number };
const record = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};
const count = (...values: unknown[]): number | undefined => values.find((value): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
);

function reportedCounts(api: Api, event: Record<string, unknown>): Counts {
  const usage = record(event.usage);
  switch (api) {
    case "openai-completions": {
      const details = record(usage.prompt_tokens_details);
      return {
        inputTokens: count(usage.prompt_tokens), outputTokens: count(usage.completion_tokens),
        cacheReadTokens: count(details.cached_tokens, usage.prompt_cache_hit_tokens, usage.cached_tokens),
        cacheWriteTokens: count(details.cache_write_tokens),
      };
    }
    case "openai-responses":
    case "openai-codex-responses": {
      const response = record(record(event.response).usage);
      const details = record(response.input_tokens_details);
      return {
        inputTokens: count(response.input_tokens), outputTokens: count(response.output_tokens),
        cacheReadTokens: count(details.cached_tokens), cacheWriteTokens: count(details.cache_write_tokens),
      };
    }
    case "anthropic-messages": {
      const counters = event.type === "message_start" ? record(record(event.message).usage) : usage;
      return {
        inputTokens: count(counters.input_tokens), outputTokens: count(counters.output_tokens),
        cacheReadTokens: count(counters.cache_read_input_tokens), cacheWriteTokens: count(counters.cache_creation_input_tokens),
      };
    }
    case "google-generative-ai": {
      const metadata = record(event.usageMetadata);
      return {
        inputTokens: count(metadata.promptTokenCount), outputTokens: count(metadata.candidatesTokenCount),
        cacheReadTokens: count(metadata.cachedContentTokenCount),
        reasoningTokens: count(metadata.thoughtsTokenCount),
      };
    }
    case "pi-messages":
      return {
        inputTokens: count(usage.input), outputTokens: count(usage.output),
        cacheReadTokens: count(usage.cacheRead), cacheWriteTokens: count(usage.cacheWrite),
      };
    default:
      return {};
  }
}

/** Read presence before pi-ai fills its mandatory numeric usage fields with zeros. */
export function trackPluginAgentTurnUsage(api: Api) {
  const counts: Counts = {};
  const keys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
  const observedKeys = [...keys, "reasoningTokens"] as const;
  return {
    observe: (event: unknown) => {
      if (!isRecord(event)) return;
      const reported = reportedCounts(api, event);
      for (const key of observedKeys) {
        const value = reported[key];
        // Counters are cumulative. Anthropic can put them in message_start and message_delta.
        if (value !== undefined) counts[key] = value;
      }
    },
    countForBudget: (replyUsage: Usage, estimatedInput: number, estimatedOutput: number) => {
      // Raw counts can distinguish missing from zero. For other adapters use
      // their normalized nonzero counters before falling back to estimates.
      const cache = (counts.cacheReadTokens ?? replyUsage.cacheRead) + (counts.cacheWriteTokens ?? replyUsage.cacheWrite);
      const uncached = api === "anthropic-messages" || api === "pi-messages";
      const input = counts.inputTokens !== undefined
        ? uncached ? counts.inputTokens + cache : Math.max(counts.inputTokens, cache)
        : replyUsage.input > 0 ? replyUsage.input + cache : Math.max(estimatedInput, cache);
      const reasoning = counts.reasoningTokens ?? 0;
      const output = counts.outputTokens !== undefined ? counts.outputTokens + reasoning
        : replyUsage.output || Math.max(estimatedOutput, reasoning);
      return input + output;
    },
    addTo: (total: PluginAgentUsage) => {
      for (const key of keys) {
        const value = counts[key];
        if (value === undefined) {
          total.incomplete = true;
          continue;
        }
        // OpenAI and Google report gross input, whereas Anthropic and Pi
        // report uncached input directly. Keep Desktop's uncached-input convention.
        const amount = key === "inputTokens" && api !== "anthropic-messages" && api !== "pi-messages"
          ? Math.max(0, value - (counts.cacheReadTokens ?? 0) - (counts.cacheWriteTokens ?? 0))
          : key === "outputTokens" ? value + (counts.reasoningTokens ?? 0) : value;
        total[key] = (total[key] ?? 0) + amount;
      }
    },
  };
}
