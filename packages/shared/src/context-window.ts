import { CODEX_CONTEXT_STRATEGY, DEFAULT_CONTEXT_STRATEGY } from "./trusted-extensions.js";

export const MIN_ADJUSTABLE_CONTEXT_WINDOW = 128_000;

export function isContextWindowAdjustable(ceiling: number): boolean {
  return Number.isSafeInteger(ceiling) && ceiling > MIN_ADJUSTABLE_CONTEXT_WINDOW;
}

export function minContextWindowPercent(ceiling: number): number {
  return isContextWindowAdjustable(ceiling) ? Math.ceil(MIN_ADJUSTABLE_CONTEXT_WINDOW * 100 / ceiling) : 100;
}

export function applyContextWindowPercent(ceiling: number, preference?: number | null) {
  const adjustable = isContextWindowAdjustable(ceiling);
  const minPercent = minContextWindowPercent(ceiling);
  const requested = typeof preference === "number" && Number.isFinite(preference) ? Math.round(preference) : 100;
  const percent = Math.min(100, Math.max(minPercent, requested));
  const effectiveWindow = percent === 100 ? ceiling : Math.round(ceiling * percent / 100);
  return { adjustable, minPercent, percent, effectiveWindow, capped: percent < 100 };
}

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

export type BuiltinContextStrategyId =
  | typeof DEFAULT_CONTEXT_STRATEGY
  | typeof CODEX_CONTEXT_STRATEGY;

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

function positiveTokenCount(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.max(1, Math.round(value));
}

/** Resolve the effective input capacity, bounded by any independent input limit. */
export function resolveEffectiveInputLimit(
  model: { inputLimit?: number; limit?: { context?: number; input?: number } },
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
