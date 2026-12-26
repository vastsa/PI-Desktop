import type { Api, Model, StopReason } from "@earendil-works/pi-ai";
import { compactionSummaryOutputBudget, estimatePromptTextTokens } from "./compaction-summary-input.js";
import type { RuntimeThinkingLevel } from "./pi-runtime-types.js";

/**
 * Size limits for a compaction summary (issue #3099).
 *
 * The summary used to inherit the request's output reserve — 80% of the
 * headroom, 53,000 tokens on a 265K window — and the update prompt told the
 * model to keep everything. Each checkpoint therefore grew from the last one,
 * the context left after compaction rose with it, and compaction came sooner
 * and took longer every generation. These limits are computed once per
 * logical compaction and shared by the single-pass, chunked, and delegate
 * paths, so every request, every intermediate running summary, and the final
 * summary with its file appendix stay inside the same budget.
 */

/** Largest visible summary, including the file appendix. */
export const COMPACTION_SUMMARY_CAP_TOKENS = 8_192;
/** Smallest visible summary a small window still gets, so a handoff fits. */
export const COMPACTION_SUMMARY_CAP_FLOOR_TOKENS = 2_048;
/** Share of the safe request budget the summary may take. */
export const COMPACTION_SUMMARY_CAP_RATIO = 0.05;
/** Largest file appendix appended after the model-written body. */
export const COMPACTION_FILE_APPENDIX_CAP_TOKENS = 1_024;
/** Share of the summary cap the file appendix may take. */
export const COMPACTION_FILE_APPENDIX_CAP_RATIO = 0.125;
/** Length the prompt asks the model to aim for, below the hard body cap. */
export const COMPACTION_SUMMARY_TARGET_MAX_TOKENS = 4_096;
export const COMPACTION_SUMMARY_TARGET_RATIO = 0.6;

/**
 * Reasoning the provider may spend on a summary when reasoning and the answer
 * share one output ceiling. The summary request never asks for more than `low`
 * effort, so these cover the two levels it can send.
 */
export const COMPACTION_SUMMARY_REASONING_RESERVE_TOKENS = {
  minimal: 2_048,
  low: 4_096,
} as const;

/**
 * APIs whose adapters add the thinking budget on top of `maxTokens`
 * (pi-ai `adjustMaxTokensForThinking`). Every other API counts reasoning
 * against the same ceiling as the visible answer.
 */
const ADDITIVE_THINKING_APIS: ReadonlySet<string> = new Set([
  "anthropic-messages",
  "bedrock-converse-stream",
]);

export type CompactionSummaryLimits = {
  /** Largest visible summary, file appendix included. */
  summaryCap: number;
  /** Largest file appendix. */
  fileCap: number;
  /** The output allowance a summary request had before these limits. */
  legacyOutput: number;
};

export function compactionSummaryLimits(input: {
  contextWindow?: number;
  inputLimit?: number;
  hardLimit: number;
  requestHeadroom: number;
  modelMaxTokens?: number;
}): CompactionSummaryLimits {
  const legacyOutput = compactionSummaryOutputBudget(input);
  const share = Math.floor(Math.max(0, input.hardLimit) * COMPACTION_SUMMARY_CAP_RATIO);
  const clamped = Math.min(
    COMPACTION_SUMMARY_CAP_TOKENS,
    Math.max(COMPACTION_SUMMARY_CAP_FLOOR_TOKENS, share),
  );
  const summaryCap = Math.max(1, Math.min(legacyOutput, clamped));
  const fileCap = Math.min(
    COMPACTION_FILE_APPENDIX_CAP_TOKENS,
    Math.floor(summaryCap * COMPACTION_FILE_APPENDIX_CAP_RATIO),
  );
  return { summaryCap, fileCap, legacyOutput };
}

export type SummaryBodyBudget = {
  /** Largest model-written body once the appendix is accounted for. */
  bodyCap: number;
  /** Length the prompt asks for. */
  target: number;
};

export function summaryBodyBudget(
  limits: CompactionSummaryLimits,
  appendixTokens: number,
): SummaryBodyBudget {
  const bodyCap = Math.max(1, limits.summaryCap - Math.max(0, appendixTokens));
  const target = Math.max(
    1,
    Math.min(
      COMPACTION_SUMMARY_TARGET_MAX_TOKENS,
      Math.floor(bodyCap * COMPACTION_SUMMARY_TARGET_RATIO),
    ),
  );
  return { bodyCap, target };
}

/**
 * Reasoning effort for a summary request: never above `low`, never enabled
 * on a model without reasoning, and off when the session is off.
 */
export function summaryThinkingLevel(
  model: Pick<Model<Api>, "reasoning">,
  level: RuntimeThinkingLevel | undefined,
): "minimal" | "low" | undefined {
  if (!model.reasoning || !level || level === "off") return undefined;
  return level === "minimal" ? "minimal" : "low";
}

/** Smallest body worth keeping reasoning for; below it reasoning is dropped instead. */
export const COMPACTION_SUMMARY_MIN_REASONING_BODY_TOKENS = 1_024;

export type SummaryRequestPlan = {
  thinking: "minimal" | "low" | undefined;
  /** Visible body the reply is held to. */
  bodyCap: number;
  /** Output ceiling sent to the provider. */
  maxTokens: number;
};

/**
 * Reasoning level and output ceiling for one summary request. A model whose
 * API shares the ceiling between reasoning and the answer gets the body cap
 * plus a reasoning reserve, so reasoning cannot consume the summary. When the
 * model's own output limit cannot hold both, the body shrinks to make room;
 * if that would leave less than a useful body, reasoning steps down to
 * `minimal` and then off. Anthropic and Bedrock add their thinking budget on
 * top of the body cap themselves.
 */
export function summaryRequestPlan(
  model: Pick<Model<Api>, "api" | "reasoning">,
  requested: "minimal" | "low" | undefined,
  bodyCap: number,
  legacyOutput: number,
): SummaryRequestPlan {
  const plain = Math.max(1, Math.min(bodyCap, legacyOutput));
  if (!requested || ADDITIVE_THINKING_APIS.has(model.api)) {
    return { thinking: requested, bodyCap: plain, maxTokens: plain };
  }
  const levels: Array<"minimal" | "low"> = requested === "low" ? ["low", "minimal"] : ["minimal"];
  for (const level of levels) {
    const room = legacyOutput - COMPACTION_SUMMARY_REASONING_RESERVE_TOKENS[level];
    const body = Math.min(bodyCap, room);
    if (body >= Math.min(bodyCap, COMPACTION_SUMMARY_MIN_REASONING_BODY_TOKENS)) {
      return { thinking: level, bodyCap: body, maxTokens: body + COMPACTION_SUMMARY_REASONING_RESERVE_TOKENS[level] };
    }
  }
  return { thinking: undefined, bodyCap: plain, maxTokens: plain };
}

/** Model-aware (CJK-corrected) token estimate of summary text. */
export function estimateSummaryTokens(text: string): number {
  return text ? estimatePromptTextTokens(text) : 0;
}

export type SummaryRejection = "empty" | "truncated" | "oversized";

/**
 * Host-side acceptance of one summary response. A reply the provider cut at
 * its output limit is rejected even when it carries text: a summary that
 * stops mid-section reads as complete and silently drops the rest.
 */
export function rejectSummaryText(
  text: string,
  stopReason: StopReason,
  bodyCap: number,
): { kind: SummaryRejection; tokens: number } | undefined {
  const tokens = estimateSummaryTokens(text);
  if (!text.trim()) return { kind: "empty", tokens };
  if (stopReason === "length") return { kind: "truncated", tokens };
  if (tokens > bodyCap) return { kind: "oversized", tokens };
  return undefined;
}

/**
 * Shared by every request of one logical compaction: at most one content
 * correction (a summary rejected as empty, truncated, or oversized is asked
 * for once more, shorter). Provider retries are separate and handled by the
 * retry policy; a cancelled request is never retried.
 */
export class SummaryCorrectionAllowance {
  private used = false;

  take(): boolean {
    if (this.used) return false;
    this.used = true;
    return true;
  }

  get spent(): boolean {
    return this.used;
  }
}

/** Everything one summary request needs to stay inside the budget. */
export type SummaryRequestBudget = {
  limits: CompactionSummaryLimits;
  correction: SummaryCorrectionAllowance;
};

export function createSummaryRequestBudget(input: {
  contextWindow?: number;
  inputLimit?: number;
  hardLimit: number;
  requestHeadroom: number;
  modelMaxTokens?: number;
}): SummaryRequestBudget {
  return {
    limits: compactionSummaryLimits(input),
    correction: new SummaryCorrectionAllowance(),
  };
}
