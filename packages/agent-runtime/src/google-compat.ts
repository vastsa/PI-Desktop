import type { ModelConfig } from "./thinking-level.js";

const GOOGLE_WIRE_APIS = new Set(["google-generative-ai", "google-vertex"]);

/**
 * Google request flags derived from a model's published reasoning options.
 *
 * Since Pi 1.11, pi-ai's Google adapters read `compat.thinkingConfig`,
 * `compat.requiresToolCallId` and `compat.supportsStrictMode`, and fall back
 * to model-id heuristics only when they are absent. Pi's own catalog sets them
 * from models.dev; Desktop builds its catalog from the same models.dev data,
 * so it derives them the same way. Without them a Gemini id without a version
 * (`gemini-helium`, `gemini-pro-latest`) gets a token budget instead of its
 * thinking level, no tool-call ids, and no strict tools.
 *
 * Effort options mean the model takes discrete thinking levels, which on
 * Google's API comes with required tool-call ids and validated tool calls.
 * Token-budget options keep the budget control. Explicit compat always wins.
 */
export function googleWireCompat(
  model: Pick<ModelConfig, "reasoning" | "reasoningOptions" | "compat">,
  api: string,
): Record<string, unknown> | undefined {
  if (!GOOGLE_WIRE_APIS.has(api) || model.reasoning !== true) return undefined;
  const options = model.reasoningOptions ?? [];
  const effort = options.some((option) => option.type === "effort");
  const budget = options.some((option) => option.type === "budget_tokens");
  if (effort === budget) return undefined;
  const derived: Record<string, unknown> = effort
    ? { thinkingConfig: "level", requiresToolCallId: true, supportsStrictMode: true }
    : { thinkingConfig: "budget" };
  return { ...derived, ...(model.compat ?? {}) };
}
