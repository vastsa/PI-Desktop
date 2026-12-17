import type {
  ModeControlAction,
  ModeControlRequest,
  ModeResolveAction,
  ModeResolveRequest,
  ModeRun,
  ModeRunBudget,
  ModeUpdateRequest,
} from "@pi-desktop/shared";
import { isModeRunOpen } from "@pi-desktop/shared";

/**
 * Presentation rules for an open mode run (ADR mode-definitions). host-core
 * owns the state machine; these helpers only decide what the status bar says
 * and which controls it offers for a given run snapshot.
 */

export function modeOverlayVisibility(run: Pick<ModeRun, "state" | "composition"> | null | undefined) {
  const overlays = run && isModeRunOpen(run.state) ? run.composition?.ui.overlays : undefined;
  return {
    goal: overlays?.includes("goal") ?? true,
    todo: overlays?.includes("todo") ?? true,
    background: overlays?.includes("background") ?? true,
  };
}

export function modeMeterRound(run: Pick<ModeRun, "state" | "activeTurnId" | "roundsCompleted" | "currentRound">): number {
  if (run.currentRound !== undefined) return run.currentRound ?? run.roundsCompleted;
  return run.roundsCompleted + (run.state === "running" && run.activeTurnId ? 1 : 0);
}

export type ModeRunStateKey =
  | "running"
  | "waitingApproval"
  | "blocked"
  | "waitingInput"
  | "error"
  | "paused"
  | "budgetExhausted";

export function modeRunStateKey(run: Pick<ModeRun, "state" | "waitReason">): ModeRunStateKey {
  switch (run.state) {
    case "running":
      return "running";
    case "paused":
      return "paused";
    case "budget_exhausted":
      return "budgetExhausted";
    case "waiting":
      if (run.waitReason === "approval") return "waitingApproval";
      if (run.waitReason === "retries" || run.waitReason === "blocked") return "blocked";
      if (run.waitReason === "error") return "error";
      return "waitingInput";
    default:
      // Closed runs are not shown; keep a total mapping for safety.
      return "waitingInput";
  }
}

export const MODE_RUN_STATE_LABEL_KEYS: Record<ModeRunStateKey, string> = {
  running: "modes.run.states.running",
  waitingApproval: "modes.run.states.waitingApproval",
  blocked: "modes.run.states.blocked",
  waitingInput: "modes.run.states.waitingInput",
  error: "modes.run.states.error",
  paused: "modes.run.states.paused",
  budgetExhausted: "modes.run.states.budgetExhausted",
};

export type ModeRunControls = {
  pause: boolean;
  resume: boolean;
  stop: boolean;
  /** End the run but let its active turn finish (Remove). */
  remove: boolean;
  /** Edit the objective and the budget. */
  edit: boolean;
  approve: boolean;
  reject: boolean;
};

export function modeRunControls(run: Pick<ModeRun, "state" | "waitReason" | "workflowDecision">): ModeRunControls {
  const open = run.state === "running" || run.state === "waiting" || run.state === "paused" || run.state === "budget_exhausted";
  const awaitingApproval = run.state === "waiting" && run.waitReason === "approval";
  const reportedBlocker = run.state === "waiting" && run.waitReason === "blocked";
  return {
    pause: !run.workflowDecision && (run.state === "running" || (run.state === "waiting" && !reportedBlocker)),
    resume: !run.workflowDecision && (run.state === "paused" || run.state === "budget_exhausted" || reportedBlocker),
    stop: open,
    remove: open,
    edit: open,
    approve: awaitingApproval,
    reject: awaitingApproval,
  };
}

/** Every request names the revision the user acted on (host CAS). */
export function modeControlRequest(run: ModeRun, action: ModeControlAction): ModeControlRequest {
  return { sessionId: run.sessionId, runId: run.id, expectedRevision: run.revision, action };
}

export function modeResolveRequest(run: ModeRun, action: ModeResolveAction): ModeResolveRequest {
  const decision = run.workflowDecision;
  const artifactRevision = decision?.kind === (action === "start" ? "start" : "approval") ? decision.artifactRevision : undefined;
  return { sessionId: run.sessionId, runId: run.id, expectedRevision: run.revision, action,
    ...(artifactRevision === undefined ? {} : { artifactRevision }),
  };
}

/** Run budget ranges, the same as a definition budget (host-core checks them again). */
export const MODE_BUDGET_LIMITS = { maxTurns: 10_000, minTokens: 1_000 } as const;

/**
 * One budget field as typed: empty is unlimited (`null`), a whole number in
 * range is the limit, anything else is `undefined` (invalid).
 */
export function parseModeBudgetField(text: string, field: keyof ModeRunBudget, minTokens: number = MODE_BUDGET_LIMITS.minTokens): number | null | undefined {
  const value = text.trim();
  if (!value) return null;
  if (!/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return undefined;
  if (field === "maxTurns") return number >= 1 && number <= MODE_BUDGET_LIMITS.maxTurns ? number : undefined;
  return number >= minTokens ? number : undefined;
}

export function modeBudgetFieldText(value: number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

export type ModeRunDraft = { input: string; acceptance?: string; maxTurns: string; maxTokens: string };

export function modeRunDraft(run: Pick<ModeRun, "input" | "maxTurns" | "maxTokens" | "details">): ModeRunDraft {
  return { input: run.input, acceptance: run.details?.acceptance, maxTurns: modeBudgetFieldText(run.maxTurns), maxTokens: modeBudgetFieldText(run.maxTokens) };
}

/**
 * The `modes.update` request for an edited draft: only changed fields are
 * sent. Returns `"invalid"` for an empty objective or an out-of-range budget,
 * and `null` when nothing changed.
 */
export function modeUpdateRequest(run: ModeRun, draft: ModeRunDraft,
  { editObjective = true, editBudget = true, editAcceptance = false }: { editObjective?: boolean; editBudget?: boolean; editAcceptance?: boolean } = {}
): ModeUpdateRequest | "invalid" | null {
  const input = draft.input.trim();
  const maxTurns = editBudget ? parseModeBudgetField(draft.maxTurns, "maxTurns") : run.maxTurns;
  const maxTokens = editBudget ? parseModeBudgetField(draft.maxTokens, "maxTokens", run.composition ? 1 : undefined) : run.maxTokens;
  if ((editObjective && !input) || maxTurns === undefined || maxTokens === undefined) return "invalid";
  const request: ModeUpdateRequest = { sessionId: run.sessionId, runId: run.id, expectedRevision: run.revision };
  if (editObjective && input !== run.input) request.input = input;
  if (editAcceptance && draft.acceptance !== undefined) {
    const acceptance = draft.acceptance.trim();
    if (acceptance.includes("\0") || new TextEncoder().encode(acceptance).length > 8_000) return "invalid";
    if (acceptance !== run.details?.acceptance) request.acceptance = acceptance;
  }
  if (maxTurns !== run.maxTurns || maxTokens !== run.maxTokens) request.budget = { maxTurns, maxTokens };
  return request.input === undefined && request.acceptance === undefined && request.budget === undefined ? null : request;
}

/** `roundsCompleted / maxTurns`, with ∞ for an unlimited budget. */
export function modeRunRounds(run: Pick<ModeRun, "roundsCompleted" | "maxTurns">): { completed: number; max: string } {
  return {
    completed: run.roundsCompleted,
    max: run.maxTurns === null || run.maxTurns === undefined ? "∞" : String(run.maxTurns),
  };
}

const MODE_ERROR_KEYS: Record<string, string> = {
  MODE_PREFERENCE_INVALID: "modes.errors.preferenceInvalid",
  MODE_RUN_ACTIVE: "modes.errors.runActive",
  MODE_NOT_FOUND: "modes.errors.notFound",
  MODE_DEFINITION_INVALID: "modes.errors.definitionInvalid",
  MODE_ID_INVALID: "modes.errors.idInvalid",
  MODE_REVISION_CONFLICT: "modes.errors.revisionConflict",
  MODE_NOT_AWAITING_APPROVAL: "modes.errors.notAwaitingApproval",
  MODE_REMOTE_UNSUPPORTED: "modes.errors.remoteUnsupported",
  MODE_INVALID_ARGUMENT: "modes.errors.invalidEdit",
  MODE_RUN_CLOSED: "modes.errors.runClosed",
};

export const MODE_ERROR_MESSAGE_KEYS: readonly string[] = Object.values(MODE_ERROR_KEYS);

export function modeErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { code?: unknown; errorCode?: unknown };
  const code = typeof value.code === "string" ? value.code : value.errorCode;
  return typeof code === "string" ? code : undefined;
}

/**
 * User-facing text for a mode IPC failure: a known `MODE_*` code is named in
 * the user's language; an invalid definition keeps the parser's first error
 * (it names the offending key); anything else keeps its message.
 */
export function modeErrorMessage(t: (key: string) => string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = modeErrorCode(error);
  const key = code ? MODE_ERROR_KEYS[code] : undefined;
  if (!key) return message;
  if (code === "MODE_DEFINITION_INVALID" && message) return `${t(key)} ${message}`;
  return t(key);
}
