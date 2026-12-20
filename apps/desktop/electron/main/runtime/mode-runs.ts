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
  MessageUsage,
  ModeClaimResult,
  ModeControlRequest,
  ModeControlResult,
  ModeOpenRunsResult,
  ModeDefinition,
  ModeResolveRequest,
  ModeReviewArtifactRequest,
  ModeReviewArtifactResult,
  ModeRun,
  ModeRunResult,
  ModeSettleResult,
  ModeTurnContext,
  ModeTurnOrigin,
  ModeUpdateRequest,
} from "@pi-desktop/shared";
import { completeModeInterrupt, createInterruptDrain, type TurnClaim } from "./mode-interrupt-recovery";
import { createContinuationScheduler, ownsContinuation } from "./mode-continuation-retry";
import { hasModeStageTransition } from "@pi-desktop/shared";
import type { ModeCatalogService } from "./mode-catalog";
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

const continuationOrigins = new WeakMap<object, Exclude<ModeTurnOrigin, "user">>();
const queuedPlanInterludes = new WeakSet<object>();
// Queue admission already holds the per-session queue lock while dispatching.
const admittedModePrompts = new WeakSet<object>();

type QueueSelection = { queuedModeId: string; queuedStaged: boolean };
const queuedSelections = new WeakMap<object, QueueSelection>();

export function queuedModeSelection(request: object): QueueSelection | undefined {
  return queuedSelections.get(request);
}

function nestedConflict() {
  return Object.assign(new Error("A staged child is already open"), { errorCode: "MODE_NESTED_STAGED_LOCKED" });
}

export function admitModePromptRequest(request: object, selection?: QueueSelection): void {
  if (selection) queuedSelections.set(request, selection);
  admittedModePrompts.add(request);
}

export function isAdmittedModePrompt(request: object): boolean {
  return admittedModePrompts.has(request);
}

export function queuedPlanInterludeRequest<T extends object>(request: T): T {
  queuedPlanInterludes.add(request);
  return request;
}

export function isQueuedPlanInterlude(request: object): boolean {
  return queuedPlanInterludes.has(request);
}

type StageBoundary = Pick<ModeRun, "id" | "stageId" | "roundsCompleted"> & { origin: Exclude<ModeTurnOrigin, "user"> };

type DeferredModeResume = { runId: string; expectedRevision: number };
const deferredModeResumes = new WeakMap<object, DeferredModeResume>();

export function modeDeferredResume(request: object): DeferredModeResume | undefined {
  return deferredModeResumes.get(request);
}

export function modeContinuationRequest<T extends object>(request: T, origin: Exclude<ModeTurnOrigin, "user">, resume?: DeferredModeResume): T {
  if (origin === "host" && resume) deferredModeResumes.set(request, resume);
  continuationOrigins.set(request, origin);
  return request;
}

export function modeContinuationOrigin(request: object): Exclude<ModeTurnOrigin, "user"> | undefined {
  return continuationOrigins.get(request);
}

export type PreparedModeTurn = { modeTurn?: ModeTurnContext; definition: ModeDefinition };

export type ModeTurnEnd = { reason: "completed" | "aborted" | "error"; usage?: MessageUsage; errorCode?: string; workflowHandoff?: string };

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
  startContinuation: (sessionId: string, origin: Exclude<ModeTurnOrigin, "user">, content: string, afterQueuedInterlude?: boolean, resumeAfterSingle?: boolean) => Promise<unknown>;
  wakeQueue?: (sessionId: string) => void;
  onContinuationExhausted?: (run: ModeRun) => void;
  /** Interrupts the session's active turn (run Stop). */
  abortTurn: (sessionId: string, turnId: string) => Promise<boolean | void>;
  interruptedTurnIdle: (sessionId: string, turnId: string) => Promise<boolean>;
  waitForTurnSettlement: (sessionId: string, turnId: string, signal?: AbortSignal) => Promise<void>;
  /**
   * Tells the runtime running `turnId` that its run changed under it: `closeout`
   * after Pause (wrap up within a few model requests), `release` after Remove
   * (finish as an ordinary turn of the mode the session returned to).
   */
  notifyTurn: (sessionId: string, turnId: string, input: ModeTurnNotice) => Promise<void>;
  hasPendingBackgroundWork?: (sessionId: string) => Promise<boolean>;
  logger: { app: (...args: any[]) => void };
  isQuitting: () => boolean;
}) {
  /** Durable turn id → the run it holds a claim on. */
  const turnRuns = new Map<string, TurnClaim & { returnTo: string }>();
  // Independent receipts can only be delivered after a workflow releases the
  // session. Wait for live work, not its queued receipt, and pin the owner.
  const deferred = new Map<string, { host: HostCaller; result: ModeSettleResult }>();
  const drain = createInterruptDrain(deps);
  const scheduler = createContinuationScheduler({
    getHost: deps.getHost, isQuitting: deps.isQuitting,
    warn: (sessionId, data) => deps.logger.app("session", "warn", "mode continuation was not started", { sessionId, data }),
    stopped: (run) => {
      returning.delete(run.sessionId);
      stageBoundaries.delete(run.sessionId);
      deps.wakeQueue?.(run.sessionId);
      deps.onContinuationExhausted?.(run);
    },
  });
  const transitionsInFlight = new Map<string, number>();
  const stageBoundaries = new Map<string, StageBoundary>();
  const interludeTurns = new Map<string, string>();

  function stageBoundary(sessionId: string, run: ModeRun | null): StageBoundary | undefined {
    const boundary = stageBoundaries.get(sessionId);
    if (boundary && run?.id === boundary.id && run.stageId === boundary.stageId && run.roundsCompleted === boundary.roundsCompleted
      && run.state === "running" && !run.activeTurnId && !run.workflowDecision) return boundary;
    stageBoundaries.delete(sessionId);
    return undefined;
  }

  function host(): HostCaller {
    const current = deps.getHost();
    if (!current) throw Object.assign(new Error("host unavailable"), { errorCode: "HOST_UNAVAILABLE" });
    return current;
  }

  // Give the parent one turn after each single-stage insertion.
  const returning = new Map<string, string>();

  function scheduleContinuation(sessionId: string, origin: Exclude<ModeTurnOrigin, "user">, run?: ModeRun): void {
    scheduler.schedule(sessionId, run, () => {
      if (returning.has(sessionId)) return deps.startContinuation(sessionId, origin, MODE_CONTINUATION_CONTENT, false, true);
      return stageBoundaries.get(sessionId)?.origin === origin
        ? deps.startContinuation(sessionId, origin, MODE_CONTINUATION_CONTENT, true)
        : deps.startContinuation(sessionId, origin, MODE_CONTINUATION_CONTENT);
    });
  }

  function continueRun(sessionId: string, result: ModeSettleResult, origin: StageBoundary["origin"]): void {
    if (!result.continue) return;
    const run = result.resumedParent ?? result.run;
    if (result.resumedParent) {
      origin = "host";
      if (result.run?.nestedKind === "single") returning.set(sessionId, result.resumedParent.id);
    }
    if (run && (result.stageTransition || result.resumedParent || (origin === "host" && run.composition))) {
      stageBoundaries.set(sessionId, { id: run.id, stageId: run.stageId, roundsCompleted: run.roundsCompleted, origin });
    }
    scheduleContinuation(sessionId, origin, run ?? undefined);
  }

  async function transition(sessionId: string, origin: StageBoundary["origin"], mutate: () => Promise<ModeSettleResult>): Promise<ModeSettleResult> {
    // Host commits before the RPC response reaches Main. A drain in that gap
    // must not consume the queue head before its boundary has been recorded.
    transitionsInFlight.set(sessionId, (transitionsInFlight.get(sessionId) ?? 0) + 1);
    try {
      const result = await mutate();
      continueRun(sessionId, result, origin);
      return result;
    } finally {
      const remaining = (transitionsInFlight.get(sessionId) ?? 1) - 1;
      if (remaining) transitionsInFlight.set(sessionId, remaining);
      else transitionsInFlight.delete(sessionId);
    }
  }

  return {
    observeClaimTransfer(sessionId: string, turnId: string, runId: string): void {
      const claim = turnRuns.get(turnId);
      if (claim?.sessionId === sessionId) turnRuns.set(turnId, { ...claim, runId });
    },
    assertEnabled: (id: string) => deps.catalog.assertEnabled(id),
    async hasPendingDecision(sessionId: string): Promise<boolean> {
      const { run } = await host().call<ModeRunResult>("modes.get", { sessionId });
      return Boolean(run?.workflowDecision);
    },
    snapshotFor: (id: string) => deps.catalog.snapshotFor(id),
    waitForTurnSettlement: (sessionId: string, turnId: string) => deps.waitForTurnSettlement(sessionId, turnId),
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
    async queueSelection(sessionId: string, modeId: string): Promise<QueueSelection> {
      await deps.catalog.assertEnabled(modeId);
      const definition = await deps.catalog.definition(modeId);
      const queuedStaged = Boolean(definition?.composition && hasModeStageTransition(definition));
      if (queuedStaged) {
        const { runs } = await this.listOpen(sessionId);
        if (runs.some(r => r.nestedKind === "staged")) throw nestedConflict();
      }
      return { queuedModeId: modeId, queuedStaged };
    },
    async queuedTurnDisposition(sessionId: string, ordinaryDesktopInput: boolean, queuedStaged?: boolean): Promise<"dispatch" | "hold" | "interlude"> {
      const { run } = await this.get(sessionId);
      if (transitionsInFlight.has(sessionId) || scheduler.retrying(sessionId) || drain.pending(sessionId)) return "hold";
      const boundary = stageBoundary(sessionId, run);
      if (run?.workflowDecision || run?.activeTurnId) return "hold";
      if (returning.has(sessionId)) {
        if (run?.id === returning.get(sessionId) && run?.state === "running") return "hold";
        returning.delete(sessionId);
      }
      if (queuedStaged !== undefined) {
        if (run?.nestedKind === "single" || (queuedStaged && run?.nestedKind === "staged")) return "hold";
        if (run?.composition && run.state === "running" && !boundary) return "hold";
        return "dispatch";
      }
      if (boundary) return ordinaryDesktopInput ? "interlude" : "hold";
      return "dispatch";
    },

    isInterlude(sessionId: string, turnId: string): boolean {
      return interludeTurns.get(turnId) === sessionId;
    },

    async registerPlanInterlude(sessionId: string, turnId: string): Promise<void> {
      const { run } = await this.get(sessionId);
      if (!stageBoundary(sessionId, run)) {
        throw Object.assign(new Error("The stage continuation changed"), { errorCode: "MODE_CONTINUATION_SKIPPED" });
      }
      interludeTurns.set(turnId, sessionId);
    },

    /** A Host-started turn may only open while the run waits for one. */
    async canContinue(sessionId: string): Promise<boolean> {
      const { run } = await host().call<ModeRunResult>("modes.get", { sessionId });
      return Boolean(run && run.state === "running" && !run.activeTurnId && ownsContinuation(run));
    },

    /** Resume a Goal already transitioned by the Host status RPC. */
    async continueGoal(sessionId: string): Promise<void> {
      const { run } = await host().call<ModeRunResult>("modes.get", { sessionId });
      if (run?.modeId === "goal" && run.state === "running" && !run.activeTurnId) scheduleContinuation(sessionId, "host", run ?? undefined);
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
      origin: ModeTurnOrigin;
      startGoal?: boolean;
      remoteWorkspace?: boolean;
      deferredResume?: DeferredModeResume;
      background?: boolean;
      queuedModeId?: string;
      queuedStaged?: boolean;
    }): Promise<PreparedModeTurn | undefined> {
      const sessionMode = goalPromptMode(input.queuedModeId ?? input.sessionMode, input.startGoal);
      // Host-origin continuations own an existing snapshot. Only new user input is gated.
      if (input.origin === "user") await deps.catalog.assertEnabled(sessionMode);
      const newGoal = input.origin === "user" && (input.startGoal === true || (input.startGoal === undefined && sessionMode === "goal"));
      const plain = isPlainMode(sessionMode);
      const local = plain && !input.remoteWorkspace ? await deps.catalog.definition(sessionMode) : undefined;
      const composedBuiltin = local?.source === "builtin" && local.composition !== undefined;
      const simpleInput = plain && input.origin === "user" && !newGoal && !composedBuiltin;
      if (simpleInput && !local && sessionMode !== "ptc") return undefined;
      const hostCaller = host();
      const { run, hasStageTransition, ptcSnapshot } = await hostCaller.call<ModeRunResult>("modes.get", {
        sessionId: input.sessionId,
        ...(sessionMode === "ptc" && input.sessionMode === "ptc" ? { includePtcSnapshot: true } : {}),
      });
      const legacyPtc = sessionMode === "ptc" && hasSavedPtcMode({ run, ptcSnapshot });
      if (input.origin !== "user" && !ownsContinuation(run)) {
        throw Object.assign(new Error("Continuation expired"), { errorCode: "MODE_CONTINUATION_SKIPPED" });
      }
      // A job receipt may start a fresh Agent reply, never a user claim on a
      // newer (possibly paused) workflow. The Host verifies the job source.
      if (input.background && run) {
        throw Object.assign(new Error("A workflow owns this session"), { errorCode: "AGENT_BUSY" });
      }
      const boundary = stageBoundary(input.sessionId, run);
      if (boundary && input.origin !== boundary.origin && input.queuedStaged === undefined) {
        throw Object.assign(new Error("The stage continuation is reserved"), { errorCode: "AGENT_BUSY" });
      }
      if (run?.workflowDecision) {
        throw Object.assign(new Error("The workflow is waiting for a decision"), { errorCode: "MODE_CLAIM_REJECTED" });
      }
      // An existing composed draft owns the next input even after a source change.
      if (legacyPtc && ptcSnapshot && run?.modeId !== "ptc" && input.origin === "user" && !ptcSnapshot.stages.length) {
        return { definition: { ...ptcSnapshot, legacyPtc: true } };
      }
      if (simpleInput && !legacyPtc && !(run?.composition && run.modeId === sessionMode)) {
        return local?.source === "user" ? { definition: local } : undefined;
      }
      const continuesFrozenRun = input.origin !== "user"
        && Boolean(run?.composition || (run?.modeId === "goal" && sessionMode === "agent"));
      let selected: ModeDefinition | undefined;
      let claim: ModeClaimResult;
      const fromQueue = input.queuedStaged !== undefined;
      const candidate = !legacyPtc && input.origin === "user" && !input.remoteWorkspace &&
        (fromQueue || (run && (run.modeId !== sessionMode || run.nestedKind || newGoal)))
        ? local ?? await deps.catalog.definition(sessionMode) : undefined;
      const staged = Boolean(candidate?.composition && hasModeStageTransition(candidate));
      if (fromQueue && staged !== input.queuedStaged) {
        throw Object.assign(new Error("Queued mode changed before dispatch"), { errorCode: "MODE_DEFINITION_INVALID" });
      }
      if (staged && run?.nestedKind === "staged") throw nestedConflict();
      if (input.deferredResume) {
        claim = await hostCaller.call<ModeClaimResult>("modes.claimDue", {
          ...input.deferredResume, sessionId: input.sessionId, turnId: input.turnId, origin: input.origin,
        });
      } else if (candidate?.composition && (fromQueue || (run && hasStageTransition))) {
        if (run && (!hasStageTransition || run.activeTurnId || run.nestedKind === "single")) {
          throw Object.assign(new Error("Workflow has not yielded"), { errorCode: "MODE_RUN_ACTIVE" });
        }
        selected = candidate;
        claim = await hostCaller.call<ModeClaimResult>("modes.start", {
          sessionId: input.sessionId, input: input.content, turnId: input.turnId, modeSnapshot: selected,
          ...(run ? { handoff: { parentRunId: run.id, expectedRevision: run.revision, kind: staged ? "staged" : "single" } } : {}),
        });
      } else if (newGoal) {
        if (run && run.modeId !== "goal") throw Object.assign(new Error("another staged mode run is active"), { errorCode: "MODE_RUN_ACTIVE" });
        selected = await this.definitionForPrompt("goal");
        if (!selected) throw Object.assign(new Error("Goal is unavailable"), { errorCode: "MODE_NOT_FOUND" });
        if (run) await this.replaceGoal(input.sessionId);
        claim = await hostCaller.call<ModeClaimResult>("modes.startGoal", {
          sessionId: input.sessionId, input: input.content, turnId: input.turnId, modeSnapshot: selected,
        });
      } else if (!run || (composedBuiltin && sessionMode === "plan" && input.origin === "user" &&
        run.modeId === "goal" && run.state === "paused" && !run.activeTurnId)) {
        selected = ptcSnapshot ?? (composedBuiltin ? local : await this.definitionForPrompt(sessionMode));
        if (plain && !composedBuiltin && !legacyPtc) throw Object.assign(new Error("no open mode run"), { errorCode: "MODE_RUN_NOT_FOUND" });
        if (!selected || selected.stages.length === 0) {
          if (input.origin !== "user") throw Object.assign(new Error("mode run is not staged"), { errorCode: "MODE_NOT_STAGED" });
          return selected ? { definition: selected } : undefined;
        }
        if (input.origin !== "user") throw Object.assign(new Error("no open mode run"), { errorCode: "MODE_RUN_NOT_FOUND" });
        claim = await hostCaller.call<ModeClaimResult>("modes.start", {
          sessionId: input.sessionId,
          input: input.content,
          turnId: input.turnId,
          ...(composedBuiltin && !legacyPtc ? { modeSnapshot: selected } : {}),
        });
      } else if (run.modeId !== sessionMode && !continuesFrozenRun) {
        if (legacyPtc || input.origin !== "user" || candidate?.composition || (composedBuiltin && sessionMode === "plan")) {
          throw Object.assign(new Error("mode run belongs to another mode"), { errorCode: "MODE_RUN_ACTIVE" });
        }
        return undefined;
      } else {
        claim = await hostCaller.call<ModeClaimResult>("modes.claimTurn", {
          sessionId: input.sessionId,
          runId: run.id,
          expectedRevision: run.revision,
          turnId: input.turnId,
          origin: input.origin,
        });
      }
      if (!claim.claimed || !claim.run) {
        if (legacyPtc || input.origin !== "user" || composedBuiltin || selected?.composition || run?.composition || claim.run?.composition) {
          throw Object.assign(new Error("mode run claim rejected"), { errorCode: "MODE_CLAIM_REJECTED" });
        }
        return undefined;
      }
      if (boundary) stageBoundaries.delete(input.sessionId);
      returning.delete(input.sessionId);
      const definition = claim.definition ?? selected;
      deferred.delete(input.sessionId);
      turnRuns.set(input.turnId, { sessionId: input.sessionId, runId: claim.run.id, returnTo: definition?.returnTo ?? "plan" });
      if (!definition) {
        await this.abandonTurn(input.sessionId, input.turnId);
        throw Object.assign(new Error("Mode run snapshot is unavailable"), { errorCode: "MODE_NOT_FOUND" });
      }
      const acceptance = claim.goalAcceptance ?? claim.run.details?.acceptance;
      return {
        // The run executes the snapshot it started with; editing the file
        // during a run never changes it.
        definition: legacyPtc ? { ...definition, legacyPtc: true } : definition,
        modeTurn: {
          runId: claim.run.id,
          stageId: claim.run.stageId,
          origin: input.origin,
          enteredStage: claim.enteredStage,
          input: claim.run.input,
          artifactPaths: claim.run.artifactPaths,
         ...(acceptance !== undefined ? { goalAcceptance: acceptance } : {}),
         ...(claim.run.details?.mayInitializeAcceptance ? { mayInitializeGoalAcceptance: true as const } : {}),
         ...(claim.goalAcceptanceRevision !== undefined ? { goalAcceptanceRevision: claim.goalAcceptanceRevision } : {}),
         ...(claim.workflowInputs ? {
           workflowInputs: claim.workflowInputs,
           workflowBudget: {
             roundsCompleted: claim.run.roundsCompleted, tokensUsed: claim.run.tokensUsed,
             maxTurns: claim.run.maxTurns, maxTokens: claim.run.maxTokens,
             ...(claim.run.stageUsage ? { stageUsage: claim.run.stageUsage } : {}),
           },
         } : {}),
        },
      };
    },

    /** Accepted input preference is independent from the Goal run's claim. */
    async resetGoalInput(sessionId: string): Promise<void> {
      await host().call("modes.resetGoalInput", { sessionId });
    },

    /** Called only after a new Goal is durable, or at its serialized dispatch. */
    async replaceGoal(sessionId: string): Promise<void> {
      for (let attempt = 0; attempt < 3; attempt++) {
        const { run } = await this.get(sessionId);
        if (!run || run.modeId !== "goal" || run.workflowDecision) return;
        try {
          await this.control({ sessionId, runId: run.id, expectedRevision: run.revision, action: "stop" });
          return;
        } catch (error) {
          const code = (error as { errorCode?: string; data?: { errorCode?: string } }).errorCode ??
            (error as { data?: { errorCode?: string } }).data?.errorCode;
          if (code !== "MODE_REVISION_CONFLICT" || attempt === 2) throw error;
        }
      }
    },

    /** Release a claim whose turn never reached the sidecar. */
    async abandonTurn(sessionId: string, turnId: string): Promise<void> {
      await this.settleTurn(sessionId, turnId, { reason: "aborted" });
    },

    async settleTurn(sessionId: string, turnId: string, end: ModeTurnEnd): Promise<void> {
      if (interludeTurns.get(turnId) === sessionId) {
        interludeTurns.delete(turnId);
        const { run } = await this.get(sessionId);
        const boundary = stageBoundary(sessionId, run);
        if (!boundary || !run) return;
        if (end.reason === "completed") {
          scheduleContinuation(sessionId, boundary.origin, run ?? undefined);
        } else {
          // Preserve the authorized destination but never treat a failed or
          // cancelled answer as permission to silently proceed to work.
          await transition(sessionId, boundary.origin, () => host().call<ModeSettleResult>("modes.deferInterlude", {
            sessionId, runId: run.id, stageId: run.stageId, expectedRevision: run.revision,
          }));
          if (stageBoundaries.get(sessionId) === boundary) stageBoundaries.delete(sessionId);
        }
        return;
      }
      const entry = turnRuns.get(turnId);
      if (!entry || entry.sessionId !== sessionId) {
        await this.resumeIfDeferred(sessionId);
        return;
      }
      turnRuns.delete(turnId);
      const settlementHost = host();
      const settle = () => settlementHost.call<ModeSettleResult>("modes.settleTurn", {
        sessionId,
        runId: entry.runId,
        turnId,
        tokens: totalTokens(end.usage),
        outcome: end.reason,
        ...(end.reason === "error" && end.errorCode ? { error: end.errorCode } : {}),
        ...(end.reason === "completed" && end.workflowHandoff ? { handoff: end.workflowHandoff } : {}),
      });
      entry.retrySettlement = settle;
      await transition(sessionId, "host", async () => {
        const result = await settle();
        if (result.continue && end.reason === "completed" && deps.hasPendingBackgroundWork) {
          if (settlementHost !== deps.getHost()) return { ...result, continue: false };
          deferred.set(sessionId, { host: settlementHost, result });
          await this.resumeIfDeferred(sessionId);
          return { ...result, continue: false };
        }
        return result;
      });
      entry.retrySettlement = undefined;
    },

    async get(sessionId: string): Promise<ModeRunResult> {
      return host().call<ModeRunResult>("modes.get", { sessionId });
    },

    async listOpen(sessionId: string): Promise<ModeOpenRunsResult> {
      return host().call<ModeOpenRunsResult>("modes.listOpen", { sessionId });
    },

    async control(request: ModeControlRequest): Promise<ModeSettleResult> {
      // Capture the displaced Plan too: its finalizer can run before the control response.
      const claims = new Map([...turnRuns].filter(([, entry]) => entry.sessionId === request.sessionId));
      const active = [...claims].find(([, entry]) => entry.runId === request.runId);
      const caller = host();
      const result = await caller.call<ModeControlResult>("modes.control", request);
      if (result.run?.state !== "running" && result.run?.id === request.runId) scheduler.cancel(request.sessionId, request.runId);
      if (result.interruptTurnId && result.run) {
        const { run, interruptTurnId } = result;
        const settled = await transition(request.sessionId, "approval", () =>
          completeModeInterrupt(deps, caller, result, run, interruptTurnId, claims.get(interruptTurnId)));
        if (!settled.continue && !deps.isQuitting() && deps.getHost() === caller) {
          if (settled.run?.state === "stopped" && settled.run.id === run.id) drain.watch(request.sessionId, interruptTurnId);
          else deps.wakeQueue?.(request.sessionId);
        }
        return settled;
      }
      if ((request.action === "pauseAfterTurn" || request.action === "interrupt") && result.run?.activeTurnId) {
        await deps.waitForTurnSettlement(request.sessionId, result.run.activeTurnId);
      }
      const warn = (message: string) => (error: unknown) => {
        deps.logger.app("session", "warn", message, { sessionId: request.sessionId, data: String(error) });
      };
      if (active) {
        const [turnId] = active;
        if (request.action === "stop") {
          await deps.abortTurn(request.sessionId, turnId).catch(warn("mode run stop could not abort the turn"));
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
      if (!active && result.run?.composition && result.run.state === "stopped" && !deps.isQuitting()) {
        deps.wakeQueue?.(request.sessionId);
      }
      continueRun(request.sessionId, result, "approval");
      return result;
    },

    /** Edit the objective or budget of an open run; applies from the next claim. */
    async update(request: ModeUpdateRequest): Promise<ModeSettleResult> {
      return host().call<ModeSettleResult>("modes.update", request);
    },

    async reviewArtifact(request: ModeReviewArtifactRequest): Promise<ModeReviewArtifactResult> {
      return host().call<ModeReviewArtifactResult>("modes.reviewArtifact", request);
    },

    async resolve(request: ModeResolveRequest): Promise<ModeSettleResult> {
      const result = await transition(request.sessionId, "approval", () => host().call<ModeSettleResult>("modes.resolve", request));
      if (result.run?.composition && result.run.state === "finished" && !deps.isQuitting()) {
        deps.wakeQueue?.(request.sessionId);
      }
      return result;
    },

    /**
     * The Host resumed the session's goal run and no turn holds it:
     * `goals.setStatus` answered `continue`. That change cleared the goal's
     * deadline, so nothing else starts its next turn.
     */
    continueResumedGoal(sessionId: string): void {
      scheduleContinuation(sessionId, "host");
    },

    /** Resume a mode run whose continuation was deferred while waiting on background work. */
    async resumeIfDeferred(sessionId?: string): Promise<void> {
      if (!sessionId) {
        await Promise.all([...deferred.keys()].map(id => this.resumeIfDeferred(id)));
        return;
      }
      const entry = deferred.get(sessionId);
      if (!entry || deps.isQuitting()) return;
      const owner = entry.result.resumedParent ?? entry.result.run;
      if (!owner || entry.host !== deps.getHost()) {
        deferred.delete(sessionId);
        return;
      }
      try {
        if (await deps.hasPendingBackgroundWork?.(sessionId)) return;
        const { run } = await entry.host.call<ModeRunResult>("modes.get", { sessionId });
        if (entry !== deferred.get(sessionId)) return;
        deferred.delete(sessionId);
        if (entry.host !== deps.getHost() || !run || run.id !== owner.id || run.stageId !== owner.stageId
          || run.roundsCompleted !== owner.roundsCompleted || run.state !== "running" || run.activeTurnId || run.workflowDecision) return;
        continueRun(sessionId, { ...entry.result, ...(entry.result.resumedParent ? { resumedParent: run } : { run }) }, "host");
      } catch (error) {
        deps.logger.app("session", "warn", "Deferred mode continuation lookup failed", { sessionId, data: String(error) });
      }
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
