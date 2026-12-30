/**
 * OpenAI Fast mode (ADR 0334). The launcher has already combined the session
 * `/fast` switch with the model binding's opt-in; pi-ai's Responses adapters
 * send `serviceTier` as `service_tier` and price the tier the response reports.
 */

import type { SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import { FAST_MODE_TIER_SERVICE_TIER, fastModeSupportedOn, type FastModeTier } from "@pi-desktop/shared";

/**
 * Ask for the session's tier on a wire that carries it; other wires keep their
 * options. pi-ai's type lists only the tiers it prices, but its Responses
 * adapters forward the value verbatim, so `ultrafast` (#2507) reaches the wire.
 */
export function withFastModeOptions(
  options: SimpleStreamOptions,
  api: string,
  fastMode: boolean,
  tier: FastModeTier = "fast",
): SimpleStreamOptions {
  if (!fastMode || !fastModeSupportedOn(api)) return options;
  return { ...options, serviceTier: FAST_MODE_TIER_SERVICE_TIER[tier] as SimpleStreamOptions["serviceTier"] };
}

/** OpenAI's published Ultrafast rates are six times a model's standard rates. */
const ULTRAFAST_COST_MULTIPLIER = 6;

/**
 * pi-ai prices only the tiers it knows, so an Ultrafast reply would be
 * estimated at the standard rate. Watch one attempt for the tier that served
 * it, because the provider may fall back to another one.
 */
export function ultrafastPricing(options: SimpleStreamOptions, api: string): {
  options: SimpleStreamOptions;
  adjustUsage?: (usage: Usage) => void;
} {
  const requested = FAST_MODE_TIER_SERVICE_TIER.ultrafast;
  if ((options.serviceTier as string | undefined) !== requested) return { options };
  let served: unknown;
  return {
    options: {
      ...options,
      onProviderStreamEvent: async (event, model) => {
        served = (event as { response?: { service_tier?: unknown } } | undefined)?.response?.service_tier ?? served;
        await options.onProviderStreamEvent?.(event, model);
      },
    },
    adjustUsage: ({ cost }) => {
      // The ChatGPT backend reports `default` for upgraded tiers too, which
      // pi-ai already reads as the requested one.
      const codexDefault = served === "default" && api === "openai-codex-responses";
      if (served !== undefined && served !== requested && !codexDefault) return;
      for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) cost[key] *= ULTRAFAST_COST_MULTIPLIER;
    },
  };
}
