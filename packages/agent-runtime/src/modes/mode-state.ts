/**
 * Mode state of one agent runtime (ADR mode-definitions): the session mode
 * id, the definition Electron main handed in for it, and the claimed run turn
 * of a staged mode. The runtime asks it for the tool policy level and the
 * mode part of the system prompt; the runtime itself only wires it in.
 */
import { modeStage, type Mode, type ModeDefinition, type ModePermission, type ModeTurnContext } from "@pi-desktop/shared";
import { canClarifyDraft, modeExecution, modePolicyLevel, offersAgentModeOnlyTools, ownModeDefinition } from "./mode-policy.js";
import { composeModeInstructions, resolveModeInjects, type ModeArtifactReader } from "./stage-brief.js";

/** Sidecar `agent.modeTurnNotice` from Electron main for the running turn. */
export type ModeTurnNoticeParams =
  | { turnId: string; runId: string; action: "closeout" }
  | { turnId: string; runId: string; action: "release"; mode: Mode; modeDefinition?: ModeDefinition };

/** Model requests a paused run's turn may still send to wrap up. */
export const MODE_CLOSEOUT_MAX_REQUESTS = 3;

/** System notice of the first turn after the user edited the run input. */
export const MODE_INPUT_EDITED_PROMPT = [
  "# Objective edited",
  "The user edited the run input since the previous turn of this run. Earlier turns, the conversation and the artifacts may describe the previous version.",
  "The run input in the brief above is the objective now: update the artifacts to it, and verify every acceptance criterion against it again before calling CompleteStage. Work already done counts only where it meets the edited objective.",
].join("\n");

/** System notice of a paused run's turn; never a user message. */
export const MODE_CLOSEOUT_PROMPT = [
  "# Run paused",
  "The user paused this mode run while this turn was working on it. Do not start new work, and do not call CompleteStage.",
  `Finish the tool call in progress if it is needed for a consistent state, then reply with a short handoff: what is done, what remains, and what the user has to decide. The host ends this turn after at most ${MODE_CLOSEOUT_MAX_REQUESTS} more model requests. The run continues only when the user resumes it.`,
].join("\n");

function sameDefinition(left: ModeDefinition | undefined, right: ModeDefinition | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

export class RuntimeModeState {
  private currentModeId: Mode;
  private currentDefinition?: ModeDefinition;
  private scripts = new AbortController();
  private turn?: ModeTurnContext;
  private queueInterlude = false;

  get isQueueInterlude(): boolean {
    return this.queueInterlude;
  }
  /** Whether the claimed turn is still running (CompleteStage, injects). */
  private turnActive = false;
  // Release may clear the claimed stage while its provider response is still streaming.
  private suppressReply = false;
  private workflowReply?: string;
  private acceptedWorkflowSummary?: string;
  private enterInjects: string[] = [];
  private compactionInjects: string[] = [];
  /** The context window was compacted at least once (restored or live). */
  private compacted: boolean;
  /** Invalidates inject reads that resolve after the turn changed. */
  private epoch = 0;
  /** Model requests sent since the user paused the run; undefined otherwise. */
  private closeoutRequests?: number;
  /** The input the previous turn of a run was claimed with. */
  private lastRunInput?: { runId: string; input: string };
  /** The user edited the run input since this runtime's previous turn of the run. */
  private inputEdited = false;

  constructor(modeId: Mode, definition?: ModeDefinition, options: { compacted?: boolean } = {}) {
    this.currentModeId = modeId;
    this.currentDefinition = ownModeDefinition(modeId, definition);
    this.compacted = options.compacted === true;
  }

  get modeId(): Mode {
    return this.currentModeId;
  }

  get definition(): ModeDefinition | undefined {
    return this.currentDefinition;
  }

  /** The run turn this runtime last started, while that turn runs. */
  get activeTurn(): ModeTurnContext | undefined {
    return this.turnActive ? this.turn : undefined;
  }

  /** The run context the tools and prompt are built for. */
  get modeTurn(): ModeTurnContext | undefined {
    return this.turn;
  }

  level(): ModePermission {
    return modePolicyLevel({ modeId: this.currentModeId, definition: this.currentDefinition, modeTurn: this.turn });
  }

  isAgentLevel(): boolean {
    return this.level() === "agent";
  }

  isWorkflowInspect(): boolean {
    return this.currentDefinition?.composition !== undefined && this.level() === "contract";
  }

  canClarifyDraft(): boolean {
    const turn = this.activeTurn;
    return Boolean(turn && this.currentDefinition && !this.closingOut
      && canClarifyDraft(modeStage(this.currentDefinition, turn.stageId)));
  }

  offersAgentModeOnlyTools(): boolean {
    return !this.currentDefinition?.legacyPtc && offersAgentModeOnlyTools(this.currentModeId);
  }

  execution() {
    return modeExecution({ modeId: this.currentModeId, definition: this.currentDefinition, modeTurn: this.turn });
  }

  usesPtc(): boolean {
    return this.execution() === "ptc";
  }

  private revokeScripts(): void {
    this.scripts.abort();
    this.scripts = new AbortController();
  }

  get scriptSignal(): AbortSignal {
    return this.scripts.signal;
  }

  /**
   * Switch the session mode or its definition. Returns whether tools and
   * prompt depend on something that changed. A different mode drops the run
   * turn: it belonged to the previous mode.
   */
  setMode(modeId: Mode, definition?: ModeDefinition): boolean {
    const own = ownModeDefinition(modeId, definition);
    if (modeId === this.currentModeId && sameDefinition(own, this.currentDefinition)) return false;
    this.revokeScripts();
    if (modeId !== this.currentModeId) this.dropTurn();
    this.currentModeId = modeId;
    this.currentDefinition = own;
    return true;
  }

  /**
   * Start a prompt with its trusted run context (or none). Resolves the
   * `on.enter` injects when the run entered the stage with this turn, and
   * the `on.compaction` injects when the context window was compacted.
   * Returns whether the prompt must be recomposed.
   */
  async beginTurn(turn: ModeTurnContext | undefined, read: ModeArtifactReader, queueInterlude = false): Promise<boolean> {
    if (turn || this.turn) this.revokeScripts();
    const hadPromptState = Boolean(this.turn) || this.queueInterlude;
    this.queueInterlude = queueInterlude;
    this.workflowReply = undefined;
    this.acceptedWorkflowSummary = undefined;
    this.epoch += 1;
    const epoch = this.epoch;
    this.turn = turn && this.currentDefinition ? turn : undefined;
    this.turnActive = Boolean(this.turn);
    this.suppressReply = this.activeComposition()?.output.reply === false;
    this.closeoutRequests = undefined;
    this.inputEdited = Boolean(
      this.turn && this.lastRunInput?.runId === this.turn.runId && this.lastRunInput.input !== this.turn.input,
    );
    if (this.turn) this.lastRunInput = { runId: this.turn.runId, input: this.turn.input };
    this.enterInjects = [];
    this.compactionInjects = [];
    const definition = this.currentDefinition;
    const stage = this.turn && definition ? modeStage(definition, this.turn.stageId) : undefined;
    if (this.turn && definition && stage) {
      const enter = this.turn.enteredStage ? await resolveModeInjects(stage.onEnter, definition, this.turn, read) : [];
      const compaction = this.compacted ? await resolveModeInjects(stage.onCompaction, definition, this.turn, read) : [];
      if (epoch !== this.epoch) return false;
      this.enterInjects = enter;
      this.compactionInjects = compaction;
    }
    return hadPromptState || Boolean(this.turn) || this.queueInterlude;
  }

  /** The prompt's turn settled; CompleteStage and injects no longer apply. */
  endTurn(): void {
    if (this.turn) this.revokeScripts();
    this.turnActive = false;
    this.suppressReply = false;
    this.closeoutRequests = undefined;
    this.workflowReply = undefined;
    this.acceptedWorkflowSummary = undefined;
  }

  recordWorkflowReply(text: string): void {
    if (this.activeComposition() && text.trim()) this.workflowReply = Array.from(text).slice(-8192).join("");
  }

  workflowHandoff(): string | undefined {
    return this.activeComposition()?.output.history ? this.workflowReply : undefined;
  }

  get suppressesWorkflowReply(): boolean {
    return this.suppressReply;
  }

  acceptWorkflowSummary(summary: string): void {
    if (!this.suppressesWorkflowReply && this.activeComposition()?.roundReplyFallback && !this.closingOut) this.acceptedWorkflowSummary = summary;
  }

  takeWorkflowReplyFallback(): string | undefined {
    const summary = this.acceptedWorkflowSummary;
    this.acceptedWorkflowSummary = undefined;
    return this.activeTurn && !this.suppressesWorkflowReply && !this.closingOut && !this.workflowReply ? summary : undefined;
  }

  private activeComposition() {
    const turn = this.activeTurn;
    return turn && this.currentDefinition ? modeStage(this.currentDefinition, turn.stageId)?.composition : undefined;
  }

  /**
   * The user paused run `runId` while this turn works on it: the turn wraps
   * up with a short handoff within `MODE_CLOSEOUT_MAX_REQUESTS` further model
   * requests. Returns whether the prompt must be recomposed.
   */
  beginCloseout(runId: string): boolean {
    if (this.activeTurn?.runId !== runId || this.closeoutRequests !== undefined) return false;
    this.closeoutRequests = 0;
    return true;
  }

  get closingOut(): boolean {
    return this.closeoutRequests !== undefined;
  }

  /** Count a model request of the active turn. */
  noteModelRequest(): void {
    if (this.closeoutRequests !== undefined) this.closeoutRequests += 1;
  }

  /** The closeout used its last model request; the turn ends at the next boundary. */
  closeoutExhausted(): boolean {
    return this.closeoutRequests !== undefined && this.closeoutRequests >= MODE_CLOSEOUT_MAX_REQUESTS;
  }

  /** Forget the run context (approved-plan execution, mode change). */
  clearTurn(): boolean {
    const had = Boolean(this.turn);
    if (had) this.revokeScripts();
    this.dropTurn();
    return had;
  }

  /**
   * A compaction replaced the context window. During a run turn the stage's
   * `on.compaction` injects are read again; returns whether the prompt must
   * be recomposed.
   */
  async afterCompaction(read: ModeArtifactReader): Promise<boolean> {
    this.compacted = true;
    const turn = this.activeTurn;
    const definition = this.currentDefinition;
    const stage = turn && definition ? modeStage(definition, turn.stageId) : undefined;
    if (!turn || !definition || !stage || stage.onCompaction.length === 0) return false;
    const epoch = this.epoch;
    const compaction = await resolveModeInjects(stage.onCompaction, definition, turn, read);
    if (epoch !== this.epoch || this.activeTurn !== turn) return false;
    this.compactionInjects = compaction;
    return true;
  }

  /** The mode part of the system prompt. */
  instructions(): string {
    if (this.queueInterlude) {
      return "Answer the queued user message from the conversation without tools. The existing Plan will continue separately. Do not implement, resubmit, or change its approval in this reply.";
    }
    const instructions = composeModeInstructions({
      modeId: this.currentModeId,
      definition: this.currentDefinition,
      modeTurn: this.turn,
      level: this.level(),
      injects: { enter: this.enterInjects, compaction: this.compactionInjects },
    });
    return [
      instructions,
      ...(this.inputEdited && this.turn ? [MODE_INPUT_EDITED_PROMPT] : []),
      ...(this.closingOut ? [this.suppressesWorkflowReply
        ? "# Run paused\nThe user paused the run. Do not start new work or call CompleteStage. Finish the tool call in progress only if required for a consistent state, then stop without a chat reply."
        : MODE_CLOSEOUT_PROMPT] : []),
    ].join("\n\n");
  }

  private dropTurn(): void {
    this.epoch += 1;
    this.closeoutRequests = undefined;
    this.inputEdited = false;
    this.turn = undefined;
    this.turnActive = false;
    this.workflowReply = undefined;
    this.acceptedWorkflowSummary = undefined;
    this.enterInjects = [];
    this.compactionInjects = [];
  }
}
