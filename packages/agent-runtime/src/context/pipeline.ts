import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextCompactionReason } from "@pi-desktop/shared";
import type { ContextBudget } from "../context-budget.js";
import type { ContextStrategy, NativeContextStrategy } from "./strategy.js";

type CompactionRetentionMode = "active_turn" | "completed_turn";

/** What the pipeline needs from the runtime that owns the session. */
export interface ContextPipelineHost {
  /** Calibrated full-request estimate; every call is a calibration step. */
  budget(messages: AgentMessage[]): ContextBudget;
  /** Write a checkpoint. Resolves false when none was installed. */
  compact(
    reason: ContextCompactionReason,
    willRetry: boolean,
    retentionMode: CompactionRetentionMode,
  ): Promise<boolean>;
  /** The last checkpoint was cut short by the user's Stop, not by a failure. */
  compactionAborted(): boolean;
}

/** Why the next provider request must not be sent. */
export type ContextGateFailure =
  /** The user stopped the turn while a checkpoint was being written. */
  | { readonly kind: "aborted" }
  /** A checkpoint was needed, failed, and the request is over the hard limit. */
  | { readonly kind: "checkpoint_failed" }
  /** The request is over the hard limit; `afterCheckpoint` if one was installed. */
  | { readonly kind: "over_limit"; readonly afterCheckpoint: boolean };

export type ContextPreflight = { readonly kind: "ready" } | ContextGateFailure;

export type ContextNextTurn<C> =
  | {
      readonly kind: "ready";
      readonly context: C;
      /** Set when the strategy kept a managed context; drives the budget reminder. */
      readonly reminderBudget?: ContextBudget;
    }
  | ContextGateFailure;

export type ContextOverflowRecovery = "recovered" | "aborted" | "failed";

const READY: ContextPreflight = { kind: "ready" };
const ABORTED: ContextGateFailure = { kind: "aborted" };
const CHECKPOINT_FAILED: ContextGateFailure = { kind: "checkpoint_failed" };

/**
 * The single place the runtime decides what the next request's context is:
 * estimate, ask the strategy, write the checkpoint it plans, then enforce the
 * hard limit. Each trigger keeps its established estimate sequence, because
 * every estimate advances the calibration step cap.
 */
export class ContextPipeline {
  private readonly strategy: ContextStrategy;
  /** Set by the `new_context` tool, consumed at the next turn boundary. */
  private pendingModelCompaction = false;
  /** Provider overflow is recovered once per run. */
  private overflowRecoveryAttempted = false;

  constructor(
    private readonly host: ContextPipelineHost,
    private readonly native: NativeContextStrategy,
  ) {
    this.strategy = native;
  }

  /** Automatic compaction is on; also gates the `new_context` tool. */
  get compactionEnabled(): boolean {
    return this.native.managesContext;
  }

  setCompactionEnabled(enabled: boolean): void {
    this.native.setEnabled(enabled);
    this.pendingModelCompaction = false;
  }

  autoCompactAt(budget: ContextBudget): number | null {
    return this.strategy.autoCompactAt(budget);
  }

  /** The model asked for a new context window at the next turn boundary. */
  requestModelCompaction(): void {
    this.pendingModelCompaction = true;
  }

  /** A run starts with a fresh overflow recovery allowance. */
  resetRun(): void {
    this.overflowRecoveryAttempted = false;
  }

  /**
   * Before a new user prompt or completion. `messages` is the live context with
   * the incoming messages appended.
   */
  async beforePrompt(messages: () => AgentMessage[]): Promise<ContextPreflight> {
    const plan = this.strategy.plan({
      trigger: "prompt",
      budget: this.host.budget(messages()),
      modelRequested: false,
    });
    if (plan.kind === "checkpoint") {
      const compacted = await this.host.compact(plan.reason, false, "completed_turn");
      if (!compacted) {
        if (this.host.compactionAborted()) return ABORTED;
        // A soft-trigger summary failure is recoverable while the hard
        // provider budget still has room.
        if (this.overHardLimit(messages())) return CHECKPOINT_FAILED;
      } else if (this.overHardLimit(messages())) {
        return { kind: "over_limit", afterCheckpoint: true };
      }
    }
    if (!this.strategy.managesContext && this.overHardLimit(messages())) {
      return { kind: "over_limit", afterCheckpoint: false };
    }
    return READY;
  }

  /** Before an approved plan executes; `messages` already holds its instruction. */
  async beforeApprovedPlan(messages: () => AgentMessage[]): Promise<ContextPreflight> {
    const plan = this.strategy.plan({
      trigger: "approved_plan",
      budget: this.host.budget(messages()),
      modelRequested: false,
    });
    let compacted = false;
    if (plan.kind === "checkpoint") {
      compacted = await this.host.compact(plan.reason, false, "active_turn");
      if (!compacted) {
        if (this.host.compactionAborted()) return ABORTED;
        if (this.overHardLimit(messages())) return CHECKPOINT_FAILED;
      }
    }
    if (this.overHardLimit(messages())) {
      return { kind: "over_limit", afterCheckpoint: compacted };
    }
    return READY;
  }

  /**
   * Between two requests of one run. `rebuild` re-reads the agent context; it
   * runs once, and once more after a checkpoint.
   */
  async beforeNextTurn<C extends { messages: AgentMessage[] }>(
    rebuild: () => C,
    retentionMode: CompactionRetentionMode,
  ): Promise<ContextNextTurn<C>> {
    const context = rebuild();
    const budget = this.host.budget(context.messages);
    const hardLimitReached = budget.tokens >= budget.hardLimit;
    if (!this.strategy.managesContext) {
      this.pendingModelCompaction = false;
      if (hardLimitReached) return { kind: "over_limit", afterCheckpoint: false };
      return { kind: "ready", context };
    }

    const modelRequested = this.pendingModelCompaction;
    this.pendingModelCompaction = false;
    const plan = this.strategy.plan({
      trigger: "between_turns",
      budget,
      modelRequested,
    });
    if (plan.kind === "keep") {
      return { kind: "ready", context, reminderBudget: budget };
    }

    const compacted = await this.host.compact(plan.reason, false, retentionMode);
    if (!compacted) {
      if (!hardLimitReached) return { kind: "ready", context };
      // A Stop that lands during the checkpoint aborts the compaction; pi's
      // loop is already aborting, so it surfaces as the abort it is.
      if (this.host.compactionAborted()) return ABORTED;
      return CHECKPOINT_FAILED;
    }
    const compactedContext = rebuild();
    const postCompactionBudget = this.host.budget(compactedContext.messages);
    if (postCompactionBudget.tokens >= postCompactionBudget.hardLimit) {
      return { kind: "over_limit", afterCheckpoint: true };
    }
    return { kind: "ready", context: compactedContext };
  }

  /** Whether a provider overflow in this run may be recovered with a checkpoint. */
  canRecoverOverflow(): boolean {
    return (
      !this.overflowRecoveryAttempted &&
      this.strategy.plan({ trigger: "overflow" }).kind === "checkpoint"
    );
  }

  /**
   * Write the overflow checkpoint claimed by `canRecoverOverflow`. The provider
   * already measured the request, so no estimate gates the retry.
   */
  async recoverOverflow(): Promise<ContextOverflowRecovery> {
    this.overflowRecoveryAttempted = true;
    const compacted = await this.host.compact("overflow", true, "active_turn");
    if (compacted) return "recovered";
    return this.host.compactionAborted() ? "aborted" : "failed";
  }

  private overHardLimit(messages: AgentMessage[]): boolean {
    const budget = this.host.budget(messages);
    return budget.tokens >= budget.hardLimit;
  }
}
