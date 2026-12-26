import {
  applyContextWindowPercent,
  builtinAutoCompactionThresholdFor,
  resolveEffectiveInputLimit,
  contextOccupancyTokens,
  effectiveContextWindow,
  modelWireIdsEqual,
  summarizeModelCalls,
  type ContextUsageDisplay,
  type MessageUsage,
  type LiveContextWindowEntry,
  type ModelInfo,
  type ProviderPublic,
  type ToolTokenUsage,
  type UiMessage,
} from "@pi-desktop/shared";
import { liveContextWindowForProvider } from "./live-context.ts";

export { contextOccupancyTokens };

export const DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * Compact context-budget label for the composer's trailing scrub: K values
 * stay whole (no decimal), M values keep exactly two decimals.
 */
export function formatContextBudget(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0K";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  const thousands = Math.round(tokens / 1_000);
  return thousands >= 1_000
    ? `${(tokens / 1_000_000).toFixed(2)}M`
    : `${thousands}K`;
}

function positiveTokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

export function usageTokenTotal(usage: MessageUsage): number {
  const reportedTotal = positiveTokenCount(usage.totalTokens);
  if (reportedTotal > 0) return reportedTotal;
  return positiveTokenCount(usage.inputTokens) + positiveTokenCount(usage.outputTokens);
}

export type TurnUsageBreakdown = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
};

/**
 * Token composition of one visual turn, built from the `usage` that
 * `getAssistantTurnSummary` already aggregated across the turn's assistant
 * messages.
 *
 * `totalTokens` is deliberately the sum of the four buckets and never the
 * provider-reported `usage.totalTokens`, which can be rounded or omit cache
 * buckets. Reasoning tokens are already part of `outputTokens`, so they are
 * never added again. Subagent spend stays out: only the parent messages'
 * usage is aggregated here, consistent with ADR 0171.
 */
export function turnUsageBreakdown(usage?: MessageUsage): TurnUsageBreakdown {
  const inputTokens = positiveTokenCount(usage?.inputTokens);
  const outputTokens = positiveTokenCount(usage?.outputTokens);
  const cacheReadTokens = positiveTokenCount(usage?.cacheReadTokens);
  const cacheWriteTokens = positiveTokenCount(usage?.cacheWriteTokens);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens:
      inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  };
}

function modelContextWindow(model: ModelInfo | undefined): number | undefined {
  const value = positiveTokenCount(model?.contextWindow);
  return value > 0 ? value : undefined;
}

function providerContextWindow(provider: ProviderPublic | undefined): number | undefined {
  const value = positiveTokenCount(provider?.contextWindow);
  return value > 0 ? value : undefined;
}

export function modelContextCapacity(
  provider: ProviderPublic | undefined,
  modelId: string | undefined,
  metadata?: ModelInfo,
  live?: Record<string, LiveContextWindowEntry>,
) {
  const binding = modelId ? provider?.models?.find(model => modelWireIdsEqual(model.id, modelId)) : undefined;
  const reported = provider && modelId && binding?.contextWindowSource !== "user"
    ? liveContextWindowForProvider(live, provider.id, modelId, provider) : undefined;
  const configured = effectiveContextWindow(modelContextWindow(metadata), binding?.contextWindow, binding?.contextWindowSource);
  const fallback = !modelId || !provider?.models?.length ? providerContextWindow(provider) : undefined;
  const window = reported ?? configured ?? fallback;
  if (!window) return undefined;
  const published = metadata?.catalogSource === "models.dev" ? metadata.limit?.context : undefined;
  const ceiling = !reported && published && published > 0 ? Math.min(window, published) : window;
  const cap = applyContextWindowPercent(ceiling, binding?.contextWindowPercent);
  const inputLimit = resolveEffectiveInputLimit({ limit: metadata?.limit }, cap.effectiveWindow);
  return { ...cap, ceiling, inputLimit };
}

export function autoCompactLine(inputLimit: number, strategy?: string, enabled = true) {
  return enabled && (!strategy || strategy === "pi-desktop" || strategy === "codex")
    ? builtinAutoCompactionThresholdFor(inputLimit, strategy) : undefined;
}

export function resolveContextCapacity(
  providerId: string | undefined,
  modelId: string | undefined,
  providerModels: Record<string, ModelInfo[]>,
  providers: ProviderPublic[],
  live?: Record<string, LiveContextWindowEntry>,
) {
  const provider = providers.find((candidate) => candidate.id === providerId);
  const catalogModel = modelId
    ? providerId
      ? providerModels[providerId]?.find((model) => modelWireIdsEqual(model.modelId, modelId))
      : Object.values(providerModels)
          .flat()
          .find((model) => modelWireIdsEqual(model.modelId, modelId))
    : undefined;
  return modelContextCapacity(provider, modelId, catalogModel, live);
}

export function resolveKnownContextWindow(...args: Parameters<typeof resolveContextCapacity>) {
  return resolveContextCapacity(...args)?.effectiveWindow;
}

export function resolveContextWindow(
  providerId: string | undefined,
  modelId: string | undefined,
  providerModels: Record<string, ModelInfo[]>,
  providers: ProviderPublic[],
): number {
  return resolveKnownContextWindow(providerId, modelId, providerModels, providers) ?? DEFAULT_CONTEXT_WINDOW;
}

export type ContextUsage = {
  usedTokens: number;
  remainingTokens: number;
  usedRatio: number;
  remainingRatio: number;
  usedPercent: number;
  remainingPercent: number;
};

export function calculateContextUsage(
  usage: MessageUsage,
  contextWindow: number,
): ContextUsage {
  const safeWindow = positiveTokenCount(contextWindow) || DEFAULT_CONTEXT_WINDOW;
  const usedTokens = contextOccupancyTokens(usage);
  const usedRatio = Math.min(1, usedTokens / safeWindow);
  const remainingRatio = 1 - usedRatio;
  const usedPercent = Math.round(usedRatio * 100);

  return {
    usedTokens,
    remainingTokens: Math.max(0, safeWindow - usedTokens),
    usedRatio,
    remainingRatio,
    usedPercent,
    remainingPercent: 100 - usedPercent,
  };
}

/**
 * Context occupancy for the composer ring. After a compaction and before the
 * next request reports usage, the checkpoint's estimate replaces the last
 * request's figure, which no longer describes the context (#2015).
 */
export function composerContextUsage(inspector: {
  usage: MessageUsage;
  contextWindow: number;
  compactedContextTokens?: number;
}): ContextUsage {
  const tokens = inspector.compactedContextTokens;
  return calculateContextUsage(
    tokens !== undefined
      ? { inputTokens: tokens, outputTokens: 0, totalTokens: tokens }
      : inspector.usage,
    inspector.contextWindow,
  );
}

/**
 * Which figure the composer ring and its summary lead with (D398). Absent or
 * unrecognised values keep the remaining-capacity default, so a persisted
 * typo never blanks the trigger.
 */
export function resolveContextUsageDisplay(value: unknown): ContextUsageDisplay {
  return value === "used" ? "used" : "remaining";
}

export type ContextUsageLevel = "comfortable" | "caution" | "warning" | "critical";

/**
 * Capacity ring severity derived strictly from actual remaining context
 * percentage, independent of whether the UI displays used or remaining tokens
 * (issue #3114):
 * - `> 30%`: `comfortable` (normal)
 * - `> 15%` and `<= 30%`: `caution` (yellow)
 * - `> 10%` and `<= 15%`: `warning` (orange)
 * - `<= 10%`: `critical` (red)
 */
export function contextUsageLevel(remainingPercent: number): ContextUsageLevel {
  if (!Number.isFinite(remainingPercent)) return "comfortable";
  if (remainingPercent <= 10) return "critical";
  if (remainingPercent <= 15) return "warning";
  if (remainingPercent <= 30) return "caution";
  return "comfortable";
}

export type ContextUsageView = {
  display: ContextUsageDisplay;
  /** Percentage the trigger, heading, and popover lead with. */
  percent: number;
  /** Token count matching `percent`. */
  tokens: number;
  /** Ring arc fill, 0–1, matching `percent`. */
  ratio: number;
};

/**
 * Pick the leading percentage/token pair for the configured display mode.
 * Capacity colors stay on `ContextUsage.remainingPercent` in both modes, so
 * "used 78%" still warns when only 22% is left.
 */
export function contextUsageView(
  usage: ContextUsage,
  display: ContextUsageDisplay,
): ContextUsageView {
  return display === "used"
    ? {
        display,
        percent: usage.usedPercent,
        tokens: usage.usedTokens,
        ratio: usage.usedRatio,
      }
    : {
        display,
        percent: usage.remainingPercent,
        tokens: usage.remainingTokens,
        ratio: usage.remainingRatio,
      };
}

function serializedLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return String(value).length;
  }
}

/**
 * Estimate the context footprint of a historical tool row when it predates
 * runtime-provided usage metadata. The runtime uses the same four characters
 * per token heuristic for its durable estimate.
 */
export function estimateToolTokenUsage(
  message: Pick<UiMessage, "toolName" | "toolArgs" | "toolResult" | "content">,
): ToolTokenUsage {
  const argumentChars = serializedLength({
    tool: message.toolName ?? "",
    arguments: message.toolArgs ?? null,
  });
  const resultChars = serializedLength(
    message.toolResult ?? message.content ?? "",
  );
  const argumentTokens = Math.ceil(argumentChars / 4);
  const resultTokens = Math.ceil(resultChars / 4);

  return {
    argumentTokens,
    resultTokens,
    totalTokens: argumentTokens + resultTokens,
    estimated: true,
  };
}

export function toolTokenUsage(message: UiMessage): ToolTokenUsage {
  return message.toolUsage ?? estimateToolTokenUsage(message);
}

export type ToolTokenUsageSummary = {
  toolName?: string;
  callCount: number;
  argumentTokens: number;
  resultTokens: number;
  totalTokens: number;
  durationMs?: number;
  estimated: true;
};

function toolDuration(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Group repeated tool calls while preserving first-seen execution order. */
export function aggregateToolTokenUsage(
  messages: UiMessage[],
): ToolTokenUsageSummary[] {
  const groups = new Map<string, ToolTokenUsageSummary>();

  for (const message of messages) {
    const toolName = message.toolName?.trim() || undefined;
    const key = toolName ?? "__unknown_tool__";
    const usage = toolTokenUsage(message);
    const durationMs = toolDuration(message.toolDurationMs);
    const existing = groups.get(key);

    if (existing) {
      existing.callCount += 1;
      existing.argumentTokens += usage.argumentTokens;
      existing.resultTokens += usage.resultTokens;
      existing.totalTokens += usage.totalTokens;
      if (durationMs !== undefined) {
        existing.durationMs = (existing.durationMs ?? 0) + durationMs;
      }
      continue;
    }

    groups.set(key, {
      toolName,
      callCount: 1,
      argumentTokens: usage.argumentTokens,
      resultTokens: usage.resultTokens,
      totalTokens: usage.totalTokens,
      durationMs,
      estimated: true,
    });
  }

  return [...groups.values()];
}

export function calculateTokenRate(
  outputTokens: number,
  responseDurationMs: number | undefined,
  usage?: MessageUsage,
): number | undefined {
  const calls = usage && summarizeModelCalls(usage);
  if (calls?.complete && calls.average !== undefined) return Math.round(calls.average * 10) / 10;
  if (
    !Number.isFinite(outputTokens) ||
    outputTokens <= 0 ||
    !Number.isFinite(responseDurationMs) ||
    responseDurationMs === undefined ||
    responseDurationMs <= 0
  ) {
    return undefined;
  }
  return Math.round(outputTokens / (responseDurationMs / 1000));
}

/**
 * Estimate visible assistant output when an interrupted provider response does
 * not include final usage. This mirrors the runtime's durable fallback.
 */
export function estimateResponseOutputTokens(
  message: Pick<UiMessage, "content" | "thinking">,
): number | undefined {
  const visible = `${message.thinking ?? ""}${message.content ?? ""}`.trim();
  return visible ? Math.max(1, Math.ceil(Array.from(visible).length / 4)) : undefined;
}

/** Add the timing metadata needed to show throughput immediately after stop. */
export function settleStoppedAssistantMetrics(
  message: UiMessage,
  stoppedAtMs = Date.now(),
): UiMessage {
  const createdAtMs = Date.parse(message.createdAt);
  const responseDurationMs =
    message.responseDurationMs ??
    (Number.isFinite(createdAtMs) ? Math.max(1, stoppedAtMs - createdAtMs) : undefined);
  const responseOutputTokens =
    positiveTokenCount(message.usage?.outputTokens) > 0
      ? message.responseOutputTokens
      : message.responseOutputTokens ?? estimateResponseOutputTokens(message);

  return {
    ...message,
    responseDurationMs,
    responseOutputTokens,
  };
}

export function calculateCacheRate(
  inputTokens: number,
  cacheReadTokens: number | undefined,
  cacheWriteTokens = 0,
): number | undefined {
  if (
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    cacheReadTokens === undefined ||
    !Number.isFinite(cacheReadTokens) ||
    cacheReadTokens < 0
  ) {
    return undefined;
  }

  const promptTokens = inputTokens + cacheReadTokens + positiveTokenCount(cacheWriteTokens);
  if (promptTokens <= 0) return undefined;
  return Math.round((cacheReadTokens / promptTokens) * 1000) / 10;
}
