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
import { CODEX_CONTEXT_STRATEGY, DEFAULT_CONTEXT_STRATEGY } from "@pi-desktop/shared";
import { estimateContextTokens } from "./pi-runtime-estimates.js";
import { DEFAULT_CONTEXT_WINDOW } from "./provider-binding.js";

/**
 * Legacy reserve-floor constant retained for callers that reference the old
 * 16,384-token floor; strategy thresholds and request safety headroom now
 * live in separate constants below (issue #3114).
 */
export const COMPACTION_RESERVE_FLOOR_TOKENS = 16_384;
/**
 * PI-Desktop style automatic compaction reserve (issue #3114, inspired by
 * OpenCode): reserve 15% of the effective window, at least 16,000 tokens on
 * regular windows, capped at 25% so small windows (32K / 64K) keep 75% usable.
 */
export const PI_DESKTOP_COMPACTION_RESERVE_FLOOR_TOKENS = 16_000;
export const PI_DESKTOP_COMPACTION_RESERVE_RATIO = 0.15;
export const PI_DESKTOP_COMPACTION_MAX_RESERVE_RATIO = 0.25;
/** Codex style automatic compaction triggers at 90% of the effective window. */
export const CODEX_AUTO_COMPACTION_TRIGGER_RATIO = 0.9;
/**
 * Host-owned request safety headroom between `hardLimit` and the effective
 * input limit (issue #3114). Decoupled from `model.maxTokens` — actual output
 * tokens are clamped dynamically by `clampOutputToContext` — while remaining
 * strictly above both built-in automatic compaction thresholds (<= 90%).
 */
export const REQUEST_SAFETY_RESERVE_FLOOR_TOKENS = 4_096;
export const REQUEST_SAFETY_RESERVE_RATIO = 0.05;
export const REQUEST_SAFETY_MAX_RESERVE_RATIO = 0.08;
/**
 * Retained-tail target as a share of the safe budget, bounded so a 32K window
 * still keeps a usable tail and a 1M window does not carry the whole session
 * forward. A single fixed token count cannot serve both.
 */
export const COMPACTION_KEEP_RECENT_RATIO = 0.2;
export const COMPACTION_MIN_KEEP_RECENT_TOKENS = 8_000;
export const COMPACTION_MAX_KEEP_RECENT_TOKENS = 64_000;
/**
 * Cap on the user messages carried across a compaction boundary, matching
 * Codex's `COMPACT_USER_MESSAGE_MAX_TOKENS`. Clamped against the safe budget so
 * a small model window is not filled by retention alone.
 */
export const COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS = 20_000;

export type BuiltinContextStrategyId =
  | typeof DEFAULT_CONTEXT_STRATEGY
  | typeof CODEX_CONTEXT_STRATEGY;

/**
 * Context limits derived from the active model's window and strategy.
 *
 * Automatic compaction threshold (`autoCompactAt`) and the host request safety
 * boundary (`hardLimit`) are intentionally separated (issue #3114):
 * - `autoCompactAt` belongs to the selected built-in policy (`pi-desktop` vs
 *   `codex`) and does not depend on `model.maxTokens`.
 * - `hardLimit` is the host-owned safety ceiling preventing unsafe requests,
 *   also independent of `model.maxTokens` because `clampOutputToContext`
 *   dynamically caps output tokens against the remaining window.
 */
export type ContextBudget = {
  /** Estimated tokens in the reconstructed model context. */
  tokens: number;
  /** Effective model context window (capped by published catalog window when both are known). */
  contextWindow: number;
  /** Effective input-token limit (capped by independent model input limit when declared). */
  inputLimit: number;
  /** Point where an uncompacted provider request is no longer allowed. */
  hardLimit: number;
  /** Automatic compaction trigger for the active strategy, capped at `hardLimit`. */
  autoCompactAt: number;
  /** Safety headroom reserved between `hardLimit` and `inputLimit`. */
  requestHeadroom: number;
  /** Approximate recent-context tokens a checkpoint should retain. */
  keepRecentTokens: number;
};

/** Fallback trigger ratio when a caller supplies only `{ hardLimit }`. */
export const AUTO_COMPACTION_TRIGGER_RATIO = 0.9;

function positiveTokenCount(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.max(1, Math.round(value));
}

/** Normalize any strategy identifier to the built-in threshold policy it inherits. */
export function resolveBuiltinContextStrategy(
  strategy?: string,
): BuiltinContextStrategyId {
  return strategy === CODEX_CONTEXT_STRATEGY
    ? CODEX_CONTEXT_STRATEGY
    : DEFAULT_CONTEXT_STRATEGY;
}

/** PI-Desktop style automatic compaction threshold on an effective window. */
export function piDesktopAutoCompactionThreshold(effectiveWindow: number): number {
  const window = Math.max(1, Math.round(effectiveWindow));
  const reserve = Math.min(
    Math.max(
      PI_DESKTOP_COMPACTION_RESERVE_FLOOR_TOKENS,
      Math.floor(window * PI_DESKTOP_COMPACTION_RESERVE_RATIO),
    ),
    Math.floor(window * PI_DESKTOP_COMPACTION_MAX_RESERVE_RATIO),
  );
  return Math.max(1, window - reserve);
}

/** Codex style automatic compaction threshold (90% of the effective window). */
export function codexAutoCompactionThreshold(effectiveWindow: number): number {
  const window = Math.max(1, Math.round(effectiveWindow));
  return Math.max(1, Math.floor(window * CODEX_AUTO_COMPACTION_TRIGGER_RATIO));
}

/** Strategy-specific built-in automatic compaction threshold on an effective window. */
export function builtinAutoCompactionThresholdFor(
  effectiveWindow: number,
  strategy?: string,
): number {
  return resolveBuiltinContextStrategy(strategy) === CODEX_CONTEXT_STRATEGY
    ? codexAutoCompactionThreshold(effectiveWindow)
    : piDesktopAutoCompactionThreshold(effectiveWindow);
}

/**
 * Start compaction before the hard boundary so estimator drift and one-turn
 * growth do not leave the provider request as the first overflow detector.
 *
 * Uses the strategy-derived `autoCompactAt` on full `ContextBudget` objects,
 * recomputes when an explicit `strategy` override is passed, and preserves the
 * legacy 90%-of-`hardLimit` fallback for partial `{ hardLimit }` callers.
 */
export function automaticCompactionThresholdFor(
  budget: Pick<ContextBudget, "hardLimit"> &
    Partial<
      Pick<
        ContextBudget,
        "autoCompactAt" | "inputLimit" | "contextWindow" | "requestHeadroom"
      >
    >,
  strategy?: string,
): number {
  const hardLimit = Math.max(1, Math.round(budget.hardLimit));
  if (strategy !== undefined) {
    const effectiveWindow =
      positiveTokenCount(budget.inputLimit) ??
      positiveTokenCount(budget.contextWindow) ??
      (budget.requestHeadroom !== undefined && Number.isFinite(budget.requestHeadroom)
        ? Math.max(1, Math.round(hardLimit + Math.max(0, budget.requestHeadroom)))
        : undefined);
    if (effectiveWindow !== undefined) {
      return Math.max(
        1,
        Math.min(builtinAutoCompactionThresholdFor(effectiveWindow, strategy), hardLimit),
      );
    }
  }
  if (
    typeof budget.autoCompactAt === "number" &&
    Number.isFinite(budget.autoCompactAt) &&
    budget.autoCompactAt > 0
  ) {
    return Math.max(1, Math.min(Math.round(budget.autoCompactAt), hardLimit));
  }
  return Math.max(1, Math.floor(hardLimit * AUTO_COMPACTION_TRIGGER_RATIO));
}

/**
 * The only model facts the budget depends on. Kept structural and optional so a
 * pi-ai `Model` passes directly, while a catalog entry that never reported a
 * window still falls back to the package defaults instead of producing NaN.
 */
export type ContextBudgetModel = {
  contextWindow?: number;
  /** Published ceiling, when a user override may have enlarged `contextWindow`. */
  catalogContextWindow?: number;
  /** Independent input-token limit (e.g. models.dev `limit.input < limit.context`). */
  limit?: { context?: number; input?: number };
  /** Explicit independent input-token limit override. */
  inputLimit?: number;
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

/** Resolve the effective context window, bounded by the published catalog ceiling when known. */
export function resolveEffectiveContextWindow(model: ContextBudgetModel): number {
  const configured = positiveTokenCount(model.contextWindow);
  const catalog = positiveTokenCount(model.catalogContextWindow);
  if (configured === undefined) return catalog ?? DEFAULT_CONTEXT_WINDOW;
  return catalog === undefined ? configured : Math.min(configured, catalog);
}

/** Resolve the effective input capacity, bounded by any independent input limit. */
export function resolveEffectiveInputLimit(
  model: ContextBudgetModel,
  contextWindow: number,
): number {
  const explicitInput = positiveTokenCount(model.inputLimit);
  const limitInput = positiveTokenCount(model.limit?.input);
  const limitContext = positiveTokenCount(model.limit?.context);
  // `limit.input === limit.context` is a mirror of the context window (as in
  // `genericModelConfig`), not an independent input cap that should clamp a
  // different `contextWindow`. Only treat `limit.input` as an independent limit
  // when `limit.context` is absent or strictly larger than `limit.input`.
  const declaredInput =
    explicitInput ??
    (limitInput !== undefined && (limitContext === undefined || limitInput < limitContext)
      ? limitInput
      : undefined);
  return declaredInput === undefined
    ? contextWindow
    : Math.min(contextWindow, declaredInput);
}

/**
 * Derive the separated request-safety, automatic-compaction, and retention
 * thresholds for a model window without estimating message tokens.
 *
 * Neither `hardLimit` nor `autoCompactAt` depends on `model.maxTokens`: dynamic
 * output capping (`clampOutputToContext`) constrains actual response length
 * against the remaining window, while the summary pipeline maintains its own
 * window-derived output budget (`compaction-summary-budget.ts`).
 */
export function contextBudgetLimitsFor(
  model: ContextBudgetModel,
  strategy?: string,
): ContextBudgetLimits {
  const contextWindow = resolveEffectiveContextWindow(model);
  const inputLimit = resolveEffectiveInputLimit(model, contextWindow);
  const safetyReserve = Math.min(
    Math.max(
      REQUEST_SAFETY_RESERVE_FLOOR_TOKENS,
      Math.ceil(inputLimit * REQUEST_SAFETY_RESERVE_RATIO),
    ),
    Math.floor(inputLimit * REQUEST_SAFETY_MAX_RESERVE_RATIO),
  );
  const requestHeadroom = Math.min(inputLimit - 1, safetyReserve);
  const hardLimit = Math.max(1, inputLimit - requestHeadroom);
  const autoCompactAt = Math.max(
    1,
    Math.min(builtinAutoCompactionThresholdFor(inputLimit, strategy), hardLimit),
  );
  const keepRecentTokens = Math.min(
    Math.max(
      COMPACTION_MIN_KEEP_RECENT_TOKENS,
      Math.min(
        COMPACTION_MAX_KEEP_RECENT_TOKENS,
        Math.floor(hardLimit * COMPACTION_KEEP_RECENT_RATIO),
      ),
    ),
    // A retained tail wider than half the safe budget would leave the summary
    // no room, so the min/max clamp above never wins on a small window.
    Math.max(1, Math.floor(hardLimit * 0.5)),
  );
  return {
    contextWindow,
    inputLimit,
    hardLimit,
    autoCompactAt,
    requestHeadroom,
    keepRecentTokens,
  };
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

/** Thresholds for a model window and strategy, plus the estimated size of `messages`. */
export function contextBudgetFor(
  model: ContextBudgetModelInput,
  messages: AgentMessage[],
  strategy?: string,
): ContextBudget {
  return {
    tokens: estimateContextTokensFor(model, messages).tokens,
    ...contextBudgetLimitsFor(model, strategy),
  };
}

/**
 * Cap on the active user message a checkpoint carries forward. Codex uses a
 * flat 20k; the clamp keeps a small model window from being filled by
 * retention alone, which would leave the summary no room.
 */
export function retainedUserMessageBudget(
  budget: Pick<ContextBudget, "hardLimit">,
): number {
  return Math.max(
    1,
    Math.min(
      COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS,
      Math.floor(budget.hardLimit * 0.5),
    ),
  );
}
