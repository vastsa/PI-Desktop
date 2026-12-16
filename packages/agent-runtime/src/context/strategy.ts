import type { ContextCompactionReason } from "@pi-desktop/shared";
import {
  automaticCompactionThresholdFor,
  type ContextBudget,
} from "../context-budget.js";

/** Where the runtime asks for a context decision. */
export type ContextTrigger =
  /** Before a new user prompt or a completion is sent. */
  | "prompt"
  /** Before an approved plan starts executing. */
  | "approved_plan"
  /** pi's `prepareNextTurn` hook, between two requests of one run. */
  | "between_turns"
  /** The provider rejected the request as too large. */
  | "overflow";

export type ContextPlanInput =
  | { readonly trigger: "overflow" }
  | {
      readonly trigger: Exclude<ContextTrigger, "overflow">;
      readonly budget: ContextBudget;
      /** The model called `new_context` since the previous turn boundary. */
      readonly modelRequested: boolean;
    };

export type ContextPlan =
  | { readonly kind: "keep" }
  | { readonly kind: "checkpoint"; readonly reason: ContextCompactionReason };

/**
 * Decides what happens to the context at each trigger. The pipeline runs the
 * decision, writes checkpoints through the runtime, and enforces the hard
 * limit; a strategy only plans.
 */
export interface ContextStrategy {
  readonly id: string;
  /**
   * False when the strategy never rewrites the context. The hard limit is then
   * enforced before every request instead of being left to the strategy.
   */
  readonly managesContext: boolean;
  plan(input: ContextPlanInput): ContextPlan;
  /** Token count at which `plan` starts checkpointing on its own, or null. */
  autoCompactAt(budget: ContextBudget): number | null;
}

const KEEP: ContextPlan = { kind: "keep" };

/**
 * The built-in strategy: checkpoint at the automatic threshold, when the model
 * asks for a new window, and once on provider overflow. Disabling automatic
 * compaction turns all three off.
 */
export class NativeContextStrategy implements ContextStrategy {
  readonly id = "native";

  constructor(private enabled: boolean) {}

  get managesContext(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  plan(input: ContextPlanInput): ContextPlan {
    if (!this.enabled) return KEEP;
    if (input.trigger === "overflow") {
      return { kind: "checkpoint", reason: "overflow" };
    }
    // Compact deterministically before the request approaches the hard limit.
    // `new_context` remains an optional earlier model request.
    if (
      input.budget.tokens >= automaticCompactionThresholdFor(input.budget) ||
      input.modelRequested
    ) {
      return { kind: "checkpoint", reason: "threshold" };
    }
    return KEEP;
  }

  autoCompactAt(budget: ContextBudget): number | null {
    return this.enabled ? automaticCompactionThresholdFor(budget) : null;
  }
}
