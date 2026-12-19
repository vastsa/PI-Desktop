/**
 * Session Expert Pre-Completion Gate (`beforeTurnFinish`), Suspected-Loop Soft
 * Guard (256 revisions), Mid-Turn Compaction Protection, and Private Tool Routing (D6, D7).
 *
 * Intercepts at 3 irreversible commit boundaries:
 * 1. `delivery`: before final ordinary `agent_end` / `finishTurn`
 * 2. `planDraft`: inside `SubmitPlan` before `plans.submit`
 * 3. `goalStage`: inside `CompleteStage` before `modes.completeStage`
 *
 * Revision loops stay strictly within the SAME `turnId` using hidden Expert
 * feedback messages (never fake user bubbles, never granting `startTurn` or Goal
 * mutation rights to the Expert). Normal revision counts are controlled by the
 * Expert plugin; only multiples of 256 consecutive revisions trigger a pause
 * confirmation (`revision_loop_guard`).
 */
import { createHash } from "node:crypto";
import {
  EXPERT_REVISION_LOOP_GUARD_THRESHOLD,
  type BeforeTurnFinishCandidate,
  type BeforeTurnFinishContext,
  type BeforeTurnFinishDecision,
  type ExpertCheckAttemptSummary,
  type ExpertCheckSpec,
  type ExpertCheckSurface,
  type ExpertConfirmationAction,
  type ExpertConfirmationSpec,
} from "@pi-desktop/shared";

export type RuntimeExpertToolSpec = {
  name: string;
  fullName: string;
  description: string;
  risk: "low" | "medium" | "high";
  planSafeActions?: string[];
  schema: Record<string, unknown>;
  ptcBinding?: string;
  expertPrivate: true;
};

export type RuntimeExpertConfig = {
  pluginId: string;
  expertId: string;
  label: string;
  version: string;
  generation: string;
  systemPrompt?: string;
  checks: ExpertCheckSpec[];
  mainPrivateTools: RuntimeExpertToolSpec[];
  mainSkills: Array<{ id: string; name: string; description: string }>;
  roleGrants: Record<
    string,
    {
      tools: RuntimeExpertToolSpec[];
      skills: Array<{ id: string; name: string; description: string }>;
      mcp: string[];
    }
  >;
  inheritGlobalSubagents: boolean;
  localSubagents: Array<{
    name: string;
    description: string;
    prompt: string;
    tools?: string[];
    model?: string;
    thinkingLevel?: string;
    expertRole: true;
  }>;
};

export type ExpertHostCaller = {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
};

export type ExpertGateOutcome =
  | { outcome: "accept" }
  | { outcome: "revise"; checkId: string; message: string; reason?: string; revisionCount: number }
  | { outcome: "blocked"; checkId: string; reason: string; details?: string }
  | { outcome: "aborted" };

export type ExpertGateCallbacks = {
  onPhase?: (phase: "expert-checking" | "expert-revising" | "idle", detail?: { checkId?: string; revisionCount?: number; reason?: string }) => void;
  getUsage?: () => { inputTokens: number; outputTokens: number; elapsedMs: number };
  isAborted?: () => boolean;
  hasPendingSteering?: () => boolean;
};

export function candidateDigestOf(surface: ExpertCheckSurface, candidate: BeforeTurnFinishCandidate): string {
  const hash = createHash("sha256");
  hash.update(surface);
  hash.update("\0");
  hash.update(candidate.assistantText ?? "");
  hash.update("\0");
  hash.update(candidate.planFilePath ?? "");
  hash.update("\0");
  hash.update(candidate.planMarkdown ?? "");
  hash.update("\0");
  hash.update(candidate.stageSummary ?? "");
  hash.update("\0");
  if (candidate.stageArtifacts) {
    for (const [k, v] of Object.entries(candidate.stageArtifacts).sort(([a], [b]) => a.localeCompare(b))) {
      hash.update(`${k}=${v}\n`);
    }
  }
  return hash.digest("hex");
}

export class ExpertFinishGate {
  private revisionCount = 0;
  private history: ExpertCheckAttemptSummary[] = [];
  private verifiedDigests = new Map<string, string>();
  private activeRevisionNotice: { checkId: string; message: string; reason?: string } | undefined;
  private awaitingConfirmation = false;
  private checkGeneration = 0;
  private invalidationWaiters = new Set<() => void>();
  private readonly loopGuardThreshold: number;

  constructor(
    private readonly sessionId: string,
    private readonly host: ExpertHostCaller,
    private readonly expert: RuntimeExpertConfig,
    private readonly callbacks: ExpertGateCallbacks = {},
    options?: { loopGuardThreshold?: number },
  ) {
    this.loopGuardThreshold = options?.loopGuardThreshold ?? EXPERT_REVISION_LOOP_GUARD_THRESHOLD;
  }

  /** Reset per-turn state at the beginning of a new durable turnId. */
  beginTurn(): void {
    this.revisionCount = 0;
    this.history = [];
    this.verifiedDigests.clear();
    this.activeRevisionNotice = undefined;
    this.awaitingConfirmation = false;
    this.checkGeneration += 1;
    this.notifyInvalidation();
  }

  /** Invalidates any in-flight check callback (called on User Stop or accepted Steer). */
  invalidateInFlight(): void {
    this.checkGeneration += 1;
    this.awaitingConfirmation = false;
    this.notifyInvalidation();
  }

  private notifyInvalidation(): void {
    if (this.invalidationWaiters.size === 0) return;
    const waiters = [...this.invalidationWaiters];
    this.invalidationWaiters.clear();
    for (const wake of waiters) wake();
  }

  private async raceInvalidation<T>(
    gen: number,
    promise: Promise<T>,
  ): Promise<{ invalidated: true } | { invalidated: false; value: T }> {
    if (gen !== this.checkGeneration) return { invalidated: true };
    const INVALIDATED = Symbol("expert-check-invalidated");
    let wake!: () => void;
    const waitInvalidated = new Promise<typeof INVALIDATED>((resolve) => {
      wake = () => resolve(INVALIDATED);
      this.invalidationWaiters.add(wake);
    });
    // Suppress unhandled rejection if the underlying RPC rejects after invalidation.
    promise.catch(() => undefined);
    try {
      const winner = await Promise.race([promise, waitInvalidated]);
      if (winner === INVALIDATED || gen !== this.checkGeneration) {
        return { invalidated: true };
      }
      return { invalidated: false, value: winner };
    } finally {
      this.invalidationWaiters.delete(wake);
    }
  }

  hasPendingConfirmation(): boolean {
    return this.awaitingConfirmation;
  }

  hasChecksFor(surface: ExpertCheckSurface): boolean {
    return this.expert.checks.some((c) => c.appliesTo.includes(surface));
  }

  /**
   * Unresolved `revise` feedback reminder injected across mid-turn compaction
   * so the model never forgets why the Expert requested a revision (D6).
   */
  compactionReminderNotice(): string | undefined {
    if (!this.activeRevisionNotice) return undefined;
    const { checkId, reason, message } = this.activeRevisionNotice;
    return [
      `[Expert "${this.expert.label}" (${this.expert.version}) active revision requirement from check "${checkId}"]`,
      ...(reason ? [`Reason: ${reason}`] : []),
      message,
    ].join("\n");
  }

  getRevisionCount(): number {
    return this.revisionCount;
  }

  getHistory(): readonly ExpertCheckAttemptSummary[] {
    return this.history;
  }

  async evaluate(
    turnId: string,
    surface: ExpertCheckSurface,
    candidate: BeforeTurnFinishCandidate,
  ): Promise<ExpertGateOutcome> {
    const checks = this.expert.checks.filter((c) => c.appliesTo.includes(surface));
    if (checks.length === 0) return { outcome: "accept" };

    const digest = candidate.candidateDigest ?? candidateDigestOf(surface, candidate);
    const enrichedCandidate: BeforeTurnFinishCandidate = { ...candidate, candidateDigest: digest };
    const gen = ++this.checkGeneration;
    const stale = () =>
      gen !== this.checkGeneration ||
      this.callbacks.isAborted?.() === true ||
      this.callbacks.hasPendingSteering?.() === true;

    for (const check of checks) {
      if (stale()) return { outcome: "aborted" };
      const cacheKey = `${surface}:${check.id}`;
      if (this.verifiedDigests.get(cacheKey) === digest) continue;

      let confirmationReply: BeforeTurnFinishContext["confirmationReply"];
      // Loop handles requestConfirmation -> user reply -> re-enter same check.
      for (let confirmRound = 0; confirmRound < 8; confirmRound += 1) {
        if (stale()) return { outcome: "aborted" };
        this.callbacks.onPhase?.("expert-checking", { checkId: check.id, revisionCount: this.revisionCount });

        const usage = this.callbacks.getUsage?.() ?? { inputTokens: 0, outputTokens: 0, elapsedMs: 0 };
        const context: BeforeTurnFinishContext = {
          sessionId: this.sessionId,
          turnId,
          surface,
          checkId: check.id,
          revisionCount: this.revisionCount,
          history: [...this.history],
          candidate: enrichedCandidate,
          usage,
          ...(confirmationReply ? { confirmationReply } : {}),
        };

        let decision: BeforeTurnFinishDecision;
        try {
          const raced = await this.raceInvalidation(
            gen,
            this.host.call<BeforeTurnFinishDecision>("experts.beforeTurnFinish", {
              sessionId: this.sessionId,
              context,
            }),
          );
          if (raced.invalidated) return { outcome: "aborted" };
          decision = raced.value;
        } catch (error) {
          if (stale()) return { outcome: "aborted" };
          const msg = error instanceof Error ? error.message : String(error);
          if (check.required !== false) {
            return { outcome: "blocked", checkId: check.id, reason: `Expert check "${check.id}" failed: ${msg}` };
          }
          decision = { action: "accept" };
        }

        if (stale()) return { outcome: "aborted" };

        if (decision.action === "accept") {
          this.history.push({
            attempt: this.history.length + 1,
            checkId: check.id,
            action: "accept",
            ...(decision.evidence ? { evidence: decision.evidence } : {}),
            timestamp: Date.now(),
          });
          this.verifiedDigests.set(cacheKey, digest);
          this.activeRevisionNotice = undefined;
          break;
        }

        if (decision.action === "blocked") {
          this.history.push({
            attempt: this.history.length + 1,
            checkId: check.id,
            action: "blocked",
            reason: decision.reason,
            timestamp: Date.now(),
          });
          this.activeRevisionNotice = undefined;
          this.callbacks.onPhase?.("idle");
          return {
            outcome: "blocked",
            checkId: check.id,
            reason: decision.reason,
            ...(decision.details ? { details: decision.details } : {}),
          };
        }

        if (decision.action === "requestConfirmation") {
          this.history.push({
            attempt: this.history.length + 1,
            checkId: check.id,
            action: "requestConfirmation",
            reason: decision.confirmation.title,
            timestamp: Date.now(),
          });
          const racedReply = await this.raceInvalidation(
            gen,
            this.askConfirmation(turnId, check.id, "expert_confirmation", decision.confirmation),
          );
          if (racedReply.invalidated || stale() || racedReply.value.status === "cancelled") {
            return { outcome: "aborted" };
          }
          const reply = racedReply.value;
          confirmationReply = {
            confirmationId: reply.confirmationId,
            actionId: reply.actionId,
            ...(reply.note !== undefined ? { note: reply.note } : {}),
          };
          continue;
        }

        if (decision.action === "revise") {
          this.revisionCount += 1;
          this.history.push({
            attempt: this.history.length + 1,
            checkId: check.id,
            action: "revise",
            ...(decision.reason ? { reason: decision.reason } : {}),
            ...(decision.evidence ? { evidence: decision.evidence } : {}),
            timestamp: Date.now(),
          });

          // High-threshold suspected-loop soft guard (every multiple of 256 revisions).
          if (this.loopGuardThreshold > 0 && this.revisionCount % this.loopGuardThreshold === 0) {
            const loopActions: ExpertConfirmationAction[] = [
              { id: "continue", label: "Continue revising", variant: "primary" },
              { id: "stop", label: "Stop revising", variant: "danger" },
            ];
            const racedLoop = await this.raceInvalidation(
              gen,
              this.askConfirmation(turnId, check.id, "revision_loop_guard", {
                title: `Suspected revision loop (${this.revisionCount} revisions)`,
                summary: [
                  `Expert "${this.expert.label}" has requested **${this.revisionCount}** consecutive revisions in this turn.`,
                  decision.reason ? `Latest reason: ${decision.reason}` : "",
                  "Choose whether to continue another revision cycle or stop here.",
                ]
                  .filter(Boolean)
                  .join("\n\n"),
                actions: loopActions,
              }),
            );
            if (racedLoop.invalidated || stale() || racedLoop.value.status === "cancelled") {
              return { outcome: "aborted" };
            }
            const loopReply = racedLoop.value;
            if (loopReply.actionId === "stop") {
              this.activeRevisionNotice = undefined;
              this.callbacks.onPhase?.("idle");
              return {
                outcome: "blocked",
                checkId: check.id,
                reason: `Stopped by user at revision loop guard (${this.revisionCount} revisions).`,
              };
            }
          }

          this.activeRevisionNotice = {
            checkId: check.id,
            message: decision.message,
            ...(decision.reason ? { reason: decision.reason } : {}),
          };
          this.callbacks.onPhase?.("expert-revising", { checkId: check.id, revisionCount: this.revisionCount, reason: decision.reason });
          return {
            outcome: "revise",
            checkId: check.id,
            message: decision.message,
            ...(decision.reason ? { reason: decision.reason } : {}),
            revisionCount: this.revisionCount,
          };
        }
      }
    }

    this.callbacks.onPhase?.("idle");
    return { outcome: "accept" };
  }

  private async askConfirmation(
    turnId: string,
    checkId: string,
    kind: "expert_confirmation" | "revision_loop_guard",
    spec: ExpertConfirmationSpec,
  ): Promise<
    | { status: "resolved"; confirmationId: string; actionId: string; note?: string }
    | { status: "cancelled"; confirmationId: string }
  > {
    this.awaitingConfirmation = true;
    try {
      return await this.host.call("experts.confirmations.request", {
        sessionId: this.sessionId,
        turnId,
        checkId,
        pluginId: this.expert.pluginId,
        expertId: this.expert.expertId,
        expertLabel: this.expert.label,
        expertVersion: this.expert.version,
        kind,
        title: spec.title,
        summary: spec.summary,
        ...(spec.previewFilePath ? { previewFilePath: spec.previewFilePath } : {}),
        actions: spec.actions,
      });
    } finally {
      this.awaitingConfirmation = false;
    }
  }
}

/** Format an Expert revision feedback message (attributed to Expert, never a fake user message). */
export function formatExpertRevisionMessage(
  expertLabel: string,
  version: string,
  checkId: string,
  message: string,
  reason?: string,
): string {
  return [
    `<expert-check-feedback expert="${expertLabel}" version="${version}" check="${checkId}">`,
    ...(reason ? [`Reason: ${reason}`] : []),
    message,
    "</expert-check-feedback>",
    "Address the Expert check feedback above within this same turn before finishing.",
  ].join("\n");
}
