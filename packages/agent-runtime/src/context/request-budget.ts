import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { MessageUsage } from "@pi-desktop/shared";
import { contextBudgetFor, type ContextBudget } from "../context-budget.js";
import {
  ContextEstimateCalibration,
  type ContextCalibration,
} from "../context-calibration.js";
import { estimateOutputCapInputTokens } from "../output-cap.js";
import { estimateContextTokens } from "../pi-runtime-estimates.js";

/** What the provider receives besides the messages. */
export type RequestBudgetShape = {
  model: Model<Api>;
  /** The agent's system prompt; only a plain string is counted. */
  systemPrompt: unknown;
  tools: Array<unknown>;
};

/**
 * The one estimator for "how large is the next provider request".
 *
 * It owns the calibration learned from provider usage reports and the estimate
 * parked for the attempt in flight, so every context decision reads the same
 * corrected number.
 */
export class RequestBudgetEstimator {
  private readonly calibration = new ContextEstimateCalibration();
  /**
   * The estimate that describes the provider attempt in flight, parked by
   * `streamFn` and consumed when that attempt settles with a usage report.
   * Without the pair there is nothing to measure the estimator against.
   */
  private inFlight?: ContextCalibration;

  /**
   * Budget for a request carrying `messages`.
   *
   * Not a pure read: calibration caps how far one correction may move from the
   * previous one, so every call is a step. Callers must not add estimates.
   */
  estimate(messages: AgentMessage[], request: RequestBudgetShape): ContextBudget {
    const budget = contextBudgetFor(request.model, messages);
    // Calibration learns from message usage; the output-cap estimator adds the
    // active system prompt and tool schemas that the provider also receives.
    // Taking the larger full-request estimate avoids double-counting overhead
    // once unanchored calibration has learned it, while keeping that overhead as
    // a hard floor before the first usable sample.
    const calibratedMessageTokens = this.calibration.correct(
      estimateContextTokens(messages, request.model),
    );
    const requestTokens = estimateOutputCapInputTokens(
      {
        messages: messages.filter(
          (message): message is Extract<AgentMessage, { content: unknown }> =>
            message.role !== "system" && "content" in message,
        ),
        ...(typeof request.systemPrompt === "string"
          ? { systemPrompt: request.systemPrompt }
          : {}),
        tools: request.tools,
      },
      request.model,
    );
    return {
      ...budget,
      tokens: Math.max(calibratedMessageTokens, requestTokens),
    };
  }

  /** Park the estimate of the provider attempt about to start. */
  park(estimate: ContextCalibration): void {
    this.inFlight = estimate;
  }

  /**
   * Fold one provider report into the estimate calibration.
   *
   * Only a completed, non-aborted response is a measurement: a failed stream
   * never carried the request, and counting one would teach the estimator from
   * a request the provider rejected. The pair is recorded against the parked
   * estimate, which describes the same context.
   *
   * The measured value is the request side only (`input + cacheRead +
   * cacheWrite`): the response's own output is not in the projection the parked
   * estimate described, and it becomes part of the *next* request's anchor.
   */
  record(usage: MessageUsage | undefined, unusable: boolean): void {
    const estimate = this.inFlight;
    this.inFlight = undefined;
    if (!estimate || unusable || !usage) return;
    const realRequestTokens =
      usage.inputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
    if (realRequestTokens <= 0) return;
    const anchored =
      estimate.lastUsageIndex !== null && estimate.usageTokens > 0;
    if (anchored) {
      this.calibration.recordAnchored(
        estimate.usageTokens,
        estimate.trailingTokens,
        realRequestTokens,
      );
    } else {
      this.calibration.recordUnanchored(
        Math.max(0, Math.round(estimate.tokens)),
        realRequestTokens,
      );
    }
  }
}
