/**
 * Context thresholds derived from the active model's window.
 *
 * The session runtime and its subagents must arrive at the same numbers: a
 * child that computed a looser budget than its parent would keep issuing
 * requests the parent already considers unsafe. Both therefore read the
 * formula from here instead of each owning a copy that can drift.
 *
 * Deliberately dependency-light — token estimation uses the pi-ai utility
 * boundary through the desktop-owned compatibility adapter, so this module
 * stays usable from any runtime context and can never form a cycle with
 * `runtime.ts`.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateContextTokens } from "./pi-runtime-estimates.js";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
} from "./provider-binding.js";

/**
 * Tokens held back from the context window for the summary prompt and the
 * model's own output. Compaction thresholds are derived from the active model's
 * window rather than configured, and this floor reproduces the reserve that
 * used to be the default setting, so the hard safety boundary is unchanged.
 */
export const COMPACTION_RESERVE_FLOOR_TOKENS = 16_384;
/**
 * Retained-tail target as a share of the safe budget, bounded so a 32K window
 * still keeps a usable tail and a 1M window does not carry the whole session
 * forward. A single fixed token count cannot serve both.
 */
export const COMPACTION_KEEP_RECENT_RATIO = 0.2;
export const COMPACTION_MIN_KEEP_RECENT_TOKENS = 8_000;
export const COMPACTION_MAX_KEEP_RECENT_TOKENS = 64_000;
/**
 * Fraction of the safe budget the checkpoint may claim for retention. The
 * retained tail and the carried user messages draw from this one pool instead
 * of each taking its own half: two independent 50% clamps could sum to the
 * entire safe budget, leaving nothing for the summary or the re-composed
 * request.
 */
export const COMPACTION_RETENTION_SHARE = 0.5;
/**
 * Cap on the user messages carried across a compaction boundary, matching
 * Codex's `COMPACT_USER_MESSAGE_MAX_TOKENS`. Clamped against the shared
 * retention pool so a small model window is not filled by retention alone.
 */
export const COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS = 20_000;

/** Context limits derived from the active model's window.
 *
 * `hardLimit` is the safety boundary: the next provider request must not be
 * issued while the context is at or above it. Automatic compaction starts at
 * 90% of that budget, inline at the next turn boundary; there is no
 * off-critical-path variant.
 */
export type ContextBudget = {
  /** Estimated tokens in the reconstructed model context. */
  tokens: number;
  /** Point where an uncompacted provider request is no longer allowed. */
  hardLimit: number;
  /** Tokens reserved for the request's own prompt and output. */
  requestHeadroom: number;
  /** Approximate recent-context tokens a checkpoint should retain. */
  keepRecentTokens: number;
};

/** Fraction of the safe request budget that starts automatic compaction. */
export const AUTO_COMPACTION_TRIGGER_RATIO = 0.9;

/**
 * Start compaction before the hard boundary so estimator drift and one-turn
 * growth do not leave the provider request as the first overflow detector.
 */
export function automaticCompactionThresholdFor(
  budget: Pick<ContextBudget, "hardLimit">,
): number {
  return Math.max(1, Math.floor(budget.hardLimit * AUTO_COMPACTION_TRIGGER_RATIO));
}

/**
 * The only model facts the budget depends on. Kept structural and optional so a
 * pi-ai `Model` passes directly, while a catalog entry that never reported a
 * window still falls back to the package defaults instead of producing NaN.
 */
export type ContextBudgetModel = {
  contextWindow?: number;
  maxTokens?: number;
};

/**
 * Estimation input. A full pi-ai `Model` additionally carries the replay
 * identity (`api`/`provider`/`id`) that hosted-search token estimation needs,
 * which is why it is named on its own next to the partial window facts above.
 */
export type ContextBudgetModelInput = ContextBudgetModel | Model<Api>;

/** Thresholds only, for callers that already know their own token count. */
export type ContextBudgetLimits = Omit<ContextBudget, "tokens">;

/**
 * Derive the safety thresholds for a model window, without estimating tokens.
 *
 * Headroom is the larger of the reserve floor, the model's own output budget,
 * and 5% of the window: a model that can emit 32K tokens needs at least that
 * much room, and a very large window needs proportionally more than the floor.
 * Every bound is clamped so a pathologically small window still yields a
 * positive limit rather than zero or a negative one.
 */
export function contextBudgetLimitsFor(
  model: ContextBudgetModel,
): ContextBudgetLimits {
  const contextWindow = Math.max(
    1,
    Math.round(model.contextWindow || DEFAULT_CONTEXT_WINDOW),
  );
  const modelOutputBudget = Math.min(
    Math.max(1, Math.round(model.maxTokens || DEFAULT_MAX_TOKENS)),
    Math.max(1, Math.floor(contextWindow * 0.25)),
  );
  const reserveFloor = Math.min(
    COMPACTION_RESERVE_FLOOR_TOKENS,
    Math.max(1, Math.floor(contextWindow * 0.5)),
  );
  const requestHeadroom = Math.min(
    contextWindow - 1,
    Math.max(reserveFloor, modelOutputBudget, Math.ceil(contextWindow * 0.05)),
  );
  const hardLimit = Math.max(1, contextWindow - requestHeadroom);
  // The retained tail and the carried user message must together stay inside
  // one pool, otherwise two independent 50% clamps can sum to the whole safe
  // budget and leave the summary and the re-composed request no room.
  const { keepRecentTokens } = retentionSplitFor(hardLimit);
  return { hardLimit, requestHeadroom, keepRecentTokens };
}

/**
 * Token estimate of `messages` as the target model will carry them.
 *
 * Hosted search is model-dependent: the Responses adapter replays a
 * `web_search_call` only for the model that produced it, so `api` is the
 * discriminant that says whether a target model is known at all. A caller with
 * partial model facts (a catalog entry, a caller test) has no target and keeps
 * the conservative estimate — every search block is charged rather than
 * assumed away.
 */
function estimateContextTokensFor(
  model: ContextBudgetModelInput,
  messages: AgentMessage[],
): ReturnType<typeof estimateContextTokens> {
  return "api" in model
    ? estimateContextTokens(messages, model)
    : estimateContextTokens(messages);
}

/** Thresholds for a model window, plus the estimated size of `messages`. */
export function contextBudgetFor(
  model: ContextBudgetModelInput,
  messages: AgentMessage[],
): ContextBudget {
  return {
    tokens: estimateContextTokensFor(model, messages).tokens,
    ...contextBudgetLimitsFor(model),
  };
}

/**
 * Cap on the active user message a checkpoint carries forward. Codex uses a
 * flat 20k, clamped against the shared retention pool so a small model window
 * is not filled by retention alone, which would leave the summary no room.
 */
export function retainedUserMessageBudget(
  budget: Pick<ContextBudget, "hardLimit">,
): number {
  return retentionSplitFor(budget.hardLimit).retainedUserMessages;
}

/**
 * The retention pool: the share of the safe budget a checkpoint may claim for
 * retention. The retained tail and the carried user message are both clamped
 * against this one pool, which is what makes their sum bounded rather than
 * able to reach the entire safe budget.
 *
 * The floor is two, not one: the tail and the user message each need a minimum
 * of one token, and two independent minimums only fit inside a pool of at
 * least two. That floor is only load-bearing below a four-token safe budget,
 * where the pool is larger than half the budget.
 */
export function retentionPoolFor(
  budget: Pick<ContextBudget, "hardLimit">,
): number {
  return Math.max(2, Math.floor(budget.hardLimit * COMPACTION_RETENTION_SHARE));
}

/**
 * How one retention pool is divided between the preserved recent tail and the
 * carried user message.
 *
 * The tail is reserved first: preserved recent conversation is what keeps a
 * session usable, while the carried user message is a convenience. Taking the
 * user message first would let it claim the entire pool on a small window and
 * collapse the tail to a single token, which is unusable.
 */
function retentionSplitFor(hardLimit: number): {
  keepRecentTokens: number;
  retainedUserMessages: number;
} {
  const pool = retentionPoolFor({ hardLimit });
  const tailRatio = Math.min(
    COMPACTION_MAX_KEEP_RECENT_TOKENS,
    Math.max(
      COMPACTION_MIN_KEEP_RECENT_TOKENS,
      Math.floor(hardLimit * COMPACTION_KEEP_RECENT_RATIO),
    ),
  );
  const keepRecentTokens = Math.min(tailRatio, Math.max(1, pool - 1));
  const retainedUserMessages = Math.min(
    COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS,
    Math.max(1, pool - keepRecentTokens),
  );
  return { keepRecentTokens, retainedUserMessages };
}
