import { isAgentLikeMode } from "@pi-desktop/shared";
/**
 * Electron main coordination for staged mode runs (ADR mode-definitions).
 *
 * host-core owns the run state machine. Main only maps turns to runs: it
 * claims a run for a durable turn before the sidecar starts it, settles the
 * claim when the turn ends, and starts the Host-requested continuation turn.
 *
 * Continuation authority travels by object identity, as in PR #2141 by
 * new-Beginner: a request object registered here carries the origin, and a
 * JSON/structured-clone copy (renderer, plugin, remote client) never does.
 */
import type {
  GoalResult,
  GoalSetStatusResult,
  MessageUsage,
  ModeClaimResult,
  ModeControlRequest,
  ModeDefinition,
  ModeResolveRequest,
  ModeRunResult,
  ModeSettleResult,
  ModeTurnContext,
  ModeTurnOrigin,
  ModeUpdateRequest,
} from "@pi-desktop/shared";
import type { ModeCatalogService } from "./mode-catalog";
import type { createRequestLifecycle } from "./request-lifecycle";
import { goalPromptMode } from "./goal-start";
import { hasSavedPtcMode } from "./legacy-ptc";
import { toSidecarModeDefinition, type SidecarModeDefinition } from "./mode-sidecar-definition";

type HostCaller = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

/** `modes.settleReturn` answer: the return mode still pending, or the one applied. */
type ModeSettleReturnResult = { pending: string | null; applied: string | null };

/** Builtins whose Host semantics need no snapshot. */
function isPlainMode(mode: string): boolean {
  return isAgentLikeMode(mode) || mode === "plan";
}

/** Model-facing content of a Host-started turn. It is never persisted as a
 * user message; the stage brief in the system prompt carries the details. */
export const MODE_CONTINUATION_CONTENT =
  "Continue the current stage of the active mode run. Follow the stage brief in the system instructions.";

/** Give a temporarily unavailable Agent Host one chance to accept manual Resume. */
const MANUAL_RESUME_RETRY_MS = 250;

const continuationOrigins = new WeakMap<object, Exclude<ModeTurnOrigin, "user">>();

export function modeContinuationRequest<T extends object>(request: T, origin: Exclude<ModeTurnOrigin, "user">): T {
  continuationOrigins.set(request, origin);
  return request;
}

export function modeContinuationOrigin(request: object): Exclude<ModeTurnOrigin, "user"> | undefined {
  return continuationOrigins.get(request);
}

export type PreparedModeTurn = { modeTurn?: ModeTurnContext; definition: ModeDefinition };

export type ModeTurnEnd = {
  reason: "completed" | "aborted" | "error";
  usage?: MessageUsage;
  errorCode?: string;
  background?: { session: boolean; request: boolean };
};

function totalTokens(usage: MessageUsage | undefined): number {
  if (!usage) return 0;
  const total = usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return Number.isSafeInteger(total) && total > 0 ? total : 0;
}

/** Sidecar `agent.modeTurnNotice` payload (without session and turn ids). */
export type ModeTurnNotice =
  | { runId: string; action: "closeout" }
  | { runId: string; action: "release"; mode: string; modeDefinition?: SidecarModeDefinition };

export type ModeRunCoordinator = ReturnType<typeof createModeRunCoordinator>;

export function createModeRunCoordinator(deps: {
  getHost: () => HostCaller | null;
  catalog: ModeCatalogService;
  /** Starts a Host-origin turn through the Agent Host admission. */
  startContinuation: (sessionId: string, origin: Exclude<ModeTurnOrigin, "user">, content: string) => Promise<unknown>;
  /** Interrupts the session's active turn (run Stop). */
  abortTurn: (sessionId: string) => Promise<void>;
  /**
   * Tells the runtime running `turnId` that its run changed under it: `closeout`
   * after Pause (wrap up within a few model requests), `release` after Remove
   * (finish as an ordinary turn of the mode the session returned to).
   */
  notifyTurn: (sessionId: string, turnId: string, input: ModeTurnNotice) => Promise<void>;
  hasPendingBackgroundWork?: (sessionId: string, sources?: Set<string>) => Promise<boolean>;
  getRequests?: () => ReturnType<typeof createRequestLifecycle> | undefined;
  logger: { app: (...args: any[]) => void };
  isQuitting: () => boolean;
}) {
  /** Durable turn id → the run it holds a claim on. */
  const turnRuns = new Map<string, { sessionId: string; runId: string; returnTo: string; goal: boolean }>();
  const pendingContinuations = new Set<string>();

  function host(): HostCaller {
    const current = deps.getHost();
    if (!current) throw Object.assign(new Error("host unavailable"), { errorCode: "HOST_UNAVAILABLE" });
    return current;
  }

  function scheduleContinuation(sessionId: string, origin: Exclude<ModeTurnOrigin, "user">): void {
    if (deps.isQuitting() || pendingContinuations.has(sessionId)) return;
    pendingContinuations.add(sessionId);
    setTimeout(() => {
      pendingContinuations.delete(sessionId);
      if (deps.isQuitting()) return;
      void deps.startContinuation(sessionId, origin, MODE_CONTINUATION_CONTENT).catch((error: unknown) => {
        // A user turn that started first owns the session; the run continues
        // from that turn's settlement instead.
        deps.logger.app("session", "warn", "mode continuation was not started", {
          sessionId,
          data: String((error as { errorCode?: string })?.errorCode ?? error),
        });
      });
    }, 0);
  }

  async function pendingWork(sessionId: string, turnId?: string) {
    const sources = new Set<string>();
    const session = await deps.hasPendingBackgroundWork?.(sessionId, sources).catch((error: unknown) => {
      deps.logger.app("session", "warn", "Goal background check failed", { sessionId, data: String(error) });
      sources.clear();
      return true;
    }) ?? false;
    return { session, request: session && (!turnId || (deps.getRequests?.()?.ownsPending(sessionId, turnId, sources) ?? true)) };
  }

  return {
    async guardGoalSettlement(params: Record<string, unknown>) {
      const { sessionId, turnId, runId } = params;
      if (typeof turnId !== "string") return;
      const entry = turnRuns.get(turnId);
      if (!entry?.goal || entry.sessionId !== sessionId || entry.runId !== runId) return;
      if ((await pendingWork(entry.sessionId, turnId)).request) {
        throw Object.assign(new Error("Waiting for automatic background results"), { errorCode: "GOAL_BACKGROUND_PENDING" });
      }
    },
    async definitionForPrompt(modeId: string): Promise<ModeDefinition | undefined> {
      const definition = await deps.catalog.definition(modeId);
      // Agent and Plan use the runtime's builtin instructions unless the user
      // overrides them; the Host never needs a snapshot for either.
      if (isPlainMode(modeId)) return definition?.source === "user" ? definition : undefined;
      if (!definition) {
        throw Object.assign(new Error("Mode is not available"), { errorCode: "MODE_NOT_FOUND" });
      }
      return definition;
    },
    /** A Host-started turn may only open while the run waits for one. */
    async canContinue(sessionId: string): Promise<boolean> {
      const { run } = await host().call<ModeRunResult>("modes.get", { sessionId });
      return Boolean(run && run.state === "running" && !run.activeTurnId && !deps.getRequests?.()?.waiting(sessionId));
    },

    /** Resume a Goal already transitioned by the Host status RPC. */
    async continueGoal(sessionId: string): Promise<void> {
      const { run } = await host().call<ModeRunResult>("modes.get", { sessionId });
      if (run?.modeId === "goal" && run.state === "running" && !run.activeTurnId) scheduleContinuation(sessionId, "host");
    },

    /**
     * Claim the session's run for a durable turn, or return a simple mode's
     * definition without a claim. A continuation that cannot claim throws, so the
     * caller closes the empty turn instead of running it.
     */
    async prepareTurn(input: {
      sessionId: string;
      turnId: string;
      sessionMode: string;
      content: string;
      origin: ModeTurnOrigin | "background";
      startGoal?: boolean;
      activeGoalTask?: boolean;
    }): Promise<PreparedModeTurn | undefined> {
      const background = input.origin === "background";
      const requests = deps.getRequests?.();
      const owner = background ? requests?.goalRunFor(input.sessionId, input.turnId) : undefined;
      const origin = input.origin === "background" ? "host" : input.origin;
      const sessionMode = goalPromptMode(input.sessionMode, !background && input.startGoal);
      const newGoal = input.origin === "user" && (input.startGoal === true || (input.startGoal === undefined && sessionMode === "goal"));
      const goalTaskActive = input.activeGoalTask === true;
      const plainInput = (origin === "user" || (background && !owner)) && !newGoal && !goalTaskActive;
      if (sessionMode !== "ptc" && isPlainMode(sessionMode) && plainInput) return undefined;
      const hostCaller = host();
      const { run, ptcSnapshot } = await hostCaller.call<ModeRunResult>("modes.get", {
        sessionId: input.sessionId, ...(sessionMode === "ptc" ? { includePtcSnapshot: true } : {}),
      });
      const legacyPtc = sessionMode === "ptc" && hasSavedPtcMode({ run, ptcSnapshot });
      if (background && (owner || goalTaskActive || run?.modeId === "goal") &&
          (!owner || run?.id !== owner || run.modeId !== "goal" || run.state !== "running")) {
        throw Object.assign(new Error("Background result does not own a running Goal"), { errorCode: "MODE_CONTINUATION_SKIPPED" });
      }
      if (sessionMode === "ptc" && !legacyPtc && plainInput) return undefined;
      if (legacyPtc && plainInput && ptcSnapshot && run?.modeId !== "ptc" && !ptcSnapshot.stages.length) {
        return { definition: { ...ptcSnapshot, legacyPtc: true } };
      }
      let selected: ModeDefinition | undefined;
      let claim: ModeClaimResult;
      if (newGoal) {
        if (run && run.modeId !== "goal") throw Object.assign(new Error("another staged mode run is active"), { errorCode: "MODE_RUN_ACTIVE" });
        selected = await this.definitionForPrompt("goal");
        if (!selected) throw Object.assign(new Error("Goal is unavailable"), { errorCode: "MODE_NOT_FOUND" });
        if (run) await this.replaceGoal(input.sessionId);
        claim = await hostCaller.call<ModeClaimResult>("modes.startGoal", {
          sessionId: input.sessionId, input: input.content, turnId: input.turnId, modeSnapshot: selected,
        });
      } else if (!run) {
        if (goalTaskActive && input.origin === "user") {
          selected = await this.definitionForPrompt("goal");
          if (!selected) throw Object.assign(new Error("Goal is unavailable"), { errorCode: "MODE_NOT_FOUND" });
          claim = await hostCaller.call<ModeClaimResult>("modes.startGoal", {
            sessionId: input.sessionId, input: input.content, turnId: input.turnId, modeSnapshot: selected,
            bindExistingGoal: true,
          });
        } else {
          if (isPlainMode(sessionMode) && !legacyPtc) throw Object.assign(new Error("no open mode run"), { errorCode: "MODE_RUN_NOT_FOUND" });
          selected = ptcSnapshot ?? await this.definitionForPrompt(sessionMode);
          if (!selected || selected.stages.length === 0) {
            if (input.origin !== "user") throw Object.assign(new Error("mode run is not staged"), { errorCode: "MODE_NOT_STAGED" });
            return selected ? { definition: selected } : undefined;
          }
          if (input.origin !== "user") throw Object.assign(new Error("no open mode run"), { errorCode: "MODE_RUN_NOT_FOUND" });
          claim = await hostCaller.call<ModeClaimResult>("modes.start", {
            sessionId: input.sessionId,
            input: input.content,
            turnId: input.turnId,
          });
        }
      } else if (
        run.modeId !== sessionMode &&
        !(run.modeId === "goal" && isAgentLikeMode(sessionMode) && (input.origin !== "user" || goalTaskActive))
      ) {
        if (input.origin !== "user") throw Object.assign(new Error("mode run belongs to another mode"), { errorCode: "MODE_RUN_ACTIVE" });
        return undefined;
      } else {
        claim = await hostCaller.call<ModeClaimResult>("modes.claimTurn", {
          sessionId: input.sessionId,
          runId: run.id,
          expectedRevision: run.revision,
          turnId: input.turnId,
          origin,
        });
      }
      if (!claim.claimed || !claim.run) {
        if (legacyPtc || input.origin !== "user") throw Object.assign(new Error("mode run claim rejected"), { errorCode: "MODE_CLAIM_REJECTED" });
        return undefined;
      }
      const definition = claim.definition ?? selected;
      const goal = claim.run.modeId === "goal";
      turnRuns.set(input.turnId, { sessionId: input.sessionId, runId: claim.run.id, returnTo: definition?.returnTo ?? "plan", goal });
      if (goal && !background) requests?.bindGoal(input.sessionId, input.turnId, claim.run.id);
      if (!definition) {
        await this.abandonTurn(input.sessionId, input.turnId);
        throw Object.assign(new Error("Mode run snapshot is unavailable"), { errorCode: "MODE_NOT_FOUND" });
      }
      return {
        // The run executes the snapshot it started with; editing the file
        // during a run never changes it.
        definition: legacyPtc && definition.id === "ptc" ? { ...definition, legacyPtc: true } : definition,
        modeTurn: {
          runId: claim.run.id,
          stageId: claim.run.stageId,
          origin,
          enteredStage: claim.enteredStage,
          input: claim.run.input,
          artifactPaths: claim.run.artifactPaths,
          ...(claim.goalAcceptance !== undefined ? { goalAcceptance: claim.goalAcceptance } : {}),
          ...(claim.goalAcceptanceRevision !== undefined ? { goalAcceptanceRevision: claim.goalAcceptanceRevision } : {}),
        },
      };
    },

    /** Accepted input preference is independent from the Goal run's claim. */
    async resetGoalInput(sessionId: string): Promise<void> {
      await host().call("modes.resetGoalInput", { sessionId });
    },

    /** Called only after a new Goal is durable, or at its serialized dispatch. */
    async replaceGoal(sessionId: string): Promise<void> {
      let activeTurn = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const { run } = await this.get(sessionId);
        if (!run || run.modeId !== "goal") break;
        const active = [...turnRuns.entries()].find(
          ([, entry]) => entry.sessionId === sessionId && entry.runId === run.id,
        );
        try {
          await host().call<ModeSettleResult>("modes.control", {
            sessionId,
            runId: run.id,
            expectedRevision: run.revision,
            action: "stop",
          });
          activeTurn = Boolean(active);
          break;
        } catch (error) {
          const code = (error as { errorCode?: string; data?: { errorCode?: string } }).errorCode ??
            (error as { data?: { errorCode?: string } }).data?.errorCode;
          if (code !== "MODE_REVISION_CONFLICT" || attempt === 2) throw error;
        }
      }
      // Stopping a Goal run pauses its durable Goal row, keeping the unique
      // Task Slot occupied. Abandon the replaced Goal before aborting the
      // active turn (which drains the queued replacement) so the new Goal can
      // claim the Task Slot cleanly.
      for (let attempt = 0; attempt < 3; attempt++) {
        const { goal } = await host().call<{ goal?: { status?: string; revision?: number } | null }>(
          "goals.get",
          { sessionId },
        );
        if (!goal || goal.status === "achieved" || goal.status === "abandoned" || typeof goal.revision !== "number") {
          break;
        }
        try {
          await host().call("goals.setStatus", {
            sessionId,
            status: "abandoned",
            expectedRevision: goal.revision,
          });
          break;
        } catch (error) {
          const code = (error as { errorCode?: string; data?: { errorCode?: string } }).errorCode ??
            (error as { data?: { errorCode?: string } }).data?.errorCode;
          if (code === "GOAL_CLOSED" || code === "GOAL_NOT_FOUND") break;
          if (code !== "GOAL_REVISION_CONFLICT" || attempt === 2) throw error;
        }
      }
      if (activeTurn) {
        await deps.abortTurn(sessionId).catch((error) => {
          deps.logger.app("session", "warn", "mode run stop could not abort the turn", {
            sessionId,
            data: String(error),
          });
        });
      }
    },

    /** Release a claim whose turn never reached the sidecar. */
    async abandonTurn(sessionId: string, turnId: string): Promise<void> {
      await this.settleTurn(sessionId, turnId, { reason: "aborted" });
    },

    async settleTurn(sessionId: string, turnId: string, end: ModeTurnEnd): Promise<void> {
      const entry = turnRuns.get(turnId);
      if (!entry || entry.sessionId !== sessionId) {
        if (!end.background?.session && end.errorCode !== "MODE_CONTINUATION_SKIPPED") await this.resumeIfDeferred(sessionId);
        return;
      }
      const pending = end.reason === "completed" ? end.background ?? await pendingWork(sessionId, turnId) : undefined;
      turnRuns.delete(turnId);
      const result = await host().call<ModeSettleResult>("modes.settleTurn", {
        sessionId,
        runId: entry.runId,
        turnId,
        tokens: totalTokens(end.usage),
        outcome: entry.goal && pending?.request ? "handoff" : end.reason,
        ...(end.reason === "error" && end.errorCode ? { error: end.errorCode } : {}),
      });
      if (result.continue && !pending?.session) scheduleContinuation(sessionId, "host");
    },

    async get(sessionId: string): Promise<ModeRunResult> {
      return host().call<ModeRunResult>("modes.get", { sessionId });
    },

    async control(request: ModeControlRequest): Promise<ModeSettleResult> {
      const active = [...turnRuns.entries()].find(([, entry]) => entry.sessionId === request.sessionId && entry.runId === request.runId);
      const result = await host().call<ModeSettleResult>("modes.control", request);
      const warn = (message: string) => (error: unknown) => {
        deps.logger.app("session", "warn", message, { sessionId: request.sessionId, data: String(error) });
      };
      if (active) {
        const [turnId] = active;
        if (request.action === "stop") {
          await deps.abortTurn(request.sessionId).catch(warn("mode run stop could not abort the turn"));
        } else if (request.action === "pause" && result.run?.state === "paused" && result.run.revision !== request.expectedRevision) {
          // Pause takes effect now: the turn wraps up instead of working on.
          await deps.notifyTurn(request.sessionId, turnId, { runId: request.runId, action: "closeout" })
            .catch(warn("mode run pause could not close out the turn"));
        } else if (request.action === "remove") {
          // The session already returned to its return mode in the Host.
          await (async () => {
            const { returnTo } = active[1];
            const returnDefinition = await deps.catalog.definition(returnTo);
            // A deleted return mode falls back to Agent, as settleReturn does.
            const mode = returnDefinition || isPlainMode(returnTo) ? returnTo : "agent";
            const modeDefinition = mode === returnTo && returnDefinition ? toSidecarModeDefinition(returnDefinition) : undefined;
            await deps.notifyTurn(request.sessionId, turnId, {
              runId: request.runId,
              action: "release",
              mode,
              ...(modeDefinition ? { modeDefinition } : {}),
            });
          })().catch(warn("mode run remove could not release the turn"));
        }
      }
      if (result.continue) scheduleContinuation(request.sessionId, "approval");
      return result;
    },

    /** Edit the objective or budget of an open run; applies from the next claim. */
    async update(request: ModeUpdateRequest): Promise<ModeSettleResult> {
      return host().call<ModeSettleResult>("modes.update", request);
    },

    async resolve(request: ModeResolveRequest): Promise<ModeSettleResult> {
      const result = await host().call<ModeSettleResult>("modes.resolve", request);
      if (result.continue) scheduleContinuation(request.sessionId, "approval");
      return result;
    },

    /**
     * The Host resumed the session's goal run and no turn holds it:
     * `goals.setStatus` answered `continue`. That change cleared the goal's
     * deadline, so nothing else starts its next turn.
     */
    async continueResumedGoal(sessionId: string, result: GoalSetStatusResult): Promise<void> {
      if (deps.isQuitting() || pendingContinuations.has(sessionId)) return;
      const owner = host();
      const { goal, resumedRun } = result;
      const restorePause = async () => {
        if (!goal || !resumedRun || deps.isQuitting() || deps.getHost() !== owner) return;
        try {
          await owner.call("goals.setStatus", {
            sessionId, status: "paused", expectedRevision: goal.revision, expectedIdleRun: resumedRun,
          });
        } catch (error) {
          // A concurrent claim, new deadline/revision, or transport failure
          // must not replace the error that stopped admission or verification.
          deps.logger.app("session", "warn", "manual Goal resume could not restore Pause", {
            sessionId, data: String(error),
          });
        }
      };
      // Return admission failures to the Goal bar so it can refresh the
      // authoritative status. Never enqueue or replay a busy user's turn.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await deps.startContinuation(sessionId, "host", MODE_CONTINUATION_CONTENT);
          return;
        } catch (error) {
          const code = (error as { errorCode?: string })?.errorCode;
          // An active or queued user turn will continue through settlement.
          if (code === "AGENT_BUSY") return;
          if (code !== "AGENT_UNAVAILABLE" || !goal || !resumedRun || attempt === 1) {
            await restorePause();
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, MANUAL_RESUME_RETRY_MS));
          if (deps.isQuitting() || deps.getHost() !== owner) throw error;
          const [{ goal: current }, { run }] = await Promise.all([
            owner.call<GoalResult>("goals.get", { sessionId }),
            owner.call<ModeRunResult>("modes.get", { sessionId }),
          ]).catch(async (readError: unknown) => {
            // An inconclusive read cannot authorize retrying admission. The
            // original Host can still conditionally pause the unchanged run.
            await restorePause();
            throw readError;
          });
          if (
            deps.isQuitting() || deps.getHost() !== owner ||
            current?.status !== "active" || current.revision !== goal.revision || current.nextDueAt !== null ||
            run?.id !== resumedRun.id || run.revision !== resumedRun.revision ||
            run.modeId !== "goal" || run.state !== "running" || run.activeTurnId
          ) throw error;
        }
      }
    },

    /** Resume a mode run whose continuation was deferred while waiting on background work. */
    async resumeIfDeferred(sessionId: string, cancelledGoals?: ReadonlySet<string>): Promise<void> {
      const { run } = await this.get(sessionId).catch(() => ({ run: null }));
      if (!run || run.state !== "running" || run.activeTurnId) return;
      if (run.modeId === "goal" && cancelledGoals?.has(run.id)) {
        await this.control({ sessionId, runId: run.id, expectedRevision: run.revision, action: "pause" }).catch(error => {
          deps.logger.app("session", "warn", "Could not pause a cancelled Goal", { sessionId, data: String(error) });
        });
        return;
      }
      if (cancelledGoals === undefined && (await pendingWork(sessionId)).session) return;
      scheduleContinuation(sessionId, "host");
    },

    /**
     * After a run closed, the Host left the session on the run's `returnTo`
     * without a snapshot (#2204). Hand it that mode's current definition, or
     * let it fall back to Agent when the mode no longer exists. Returns
     * whether the session's mode row changed.
     */
    async settleReturn(sessionId: string, run: { id: string; state: string }): Promise<boolean> {
      if (run.state !== "finished" && run.state !== "stopped") return false;
      const hostCaller = host();
      const { pending } = await hostCaller.call<ModeSettleReturnResult>("modes.settleReturn", { sessionId, runId: run.id });
      if (!pending) return false;
      const modeSnapshot = await deps.catalog.definition(pending);
      const { applied } = await hostCaller.call<ModeSettleReturnResult>("modes.settleReturn", {
        sessionId,
        runId: run.id,
        mode: pending,
        ...(modeSnapshot ? { modeSnapshot } : {}),
      });
      if (applied && applied !== pending) {
        deps.logger.app("session", "warn", "mode run return mode no longer exists; session uses agent", {
          sessionId,
          data: pending,
        });
      }
      return Boolean(applied);
    },

    /** Test seam and diagnostics. */
    claimedTurns: (): ReadonlyMap<string, { sessionId: string; runId: string }> => turnRuns,
  };
}
