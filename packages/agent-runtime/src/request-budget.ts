import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { normalizeContext, type Api, type Message, type Model } from "@earendil-works/pi-ai";
import { contextBudgetLimitsFor, type ContextBudget } from "./context-budget.js";
import type { MessageUsage } from "@pi-desktop/shared";
import type { ContextCalibration, ContextEstimateCalibration } from "./context-calibration.js";
import { estimateOutputCapInputTokens, requestTranscript } from "./output-cap.js";
import { estimateContextTokens, estimateTokens } from "./pi-runtime-estimates.js";

export function recordRequestUsage(
  calibration: ContextEstimateCalibration, estimate: ContextCalibration, usage: MessageUsage,
): void {
  const tokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  if (tokens <= 0) return;
  if (estimate.lastUsageIndex !== null && estimate.usageTokens > 0) {
    calibration.recordAnchored(estimate.usageTokens, estimate.trailingTokens, tokens);
  } else {
    calibration.recordUnanchored(Math.max(0, Math.round(estimate.tokens)), tokens);
  }
}

export function nativeRequestBudget(
  model: Model<Api>, messages: AgentMessage[], calibration: ContextEstimateCalibration,
  systemPrompt: string | undefined, tools: AgentTool[],
): ContextBudget {
  // The calibration can already include overhead. Use the full request as a
  // floor, not an extra charge, before the first usable provider report.
  const calibrated = calibration.correct(estimateContextTokens(messages, model));
  const request = estimateOutputCapInputTokens({
    messages: messages.filter(
      (message): message is Extract<AgentMessage, { content: unknown }> =>
        message.role !== "system" && "content" in message,
    ),
    ...(typeof systemPrompt === "string" ? { systemPrompt } : {}),
    tools,
  }, model);
  return { ...contextBudgetLimitsFor(model), tokens: Math.max(calibrated, request) };
}

/** Previous assistant usage describes a different projection, even if the
 * assistant carrying it survived the fold. Re-estimate this wire transcript. */
export function strategyRequestBudget(model: Model<Api>, messages: Message[]): ContextBudget {
  const request = requestTranscript(model, normalizeContext({ messages }));
  const tokens = Math.max(
    estimateOutputCapInputTokens(request, model),
    request.messages.reduce((sum, message) => sum + estimateTokens(message, model), 0),
  );
  const limits = contextBudgetLimitsFor(model);
  if (!Number.isFinite(tokens) || tokens >= limits.hardLimit) {
    throw new Error("CONTEXT_TOO_LARGE: projected context exceeds the safe model budget");
  }
  return { ...limits, tokens };
}
