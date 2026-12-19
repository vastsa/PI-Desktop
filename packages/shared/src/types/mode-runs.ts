/**
 * Wire types for staged mode runs (ADR mode-definitions). host-core owns the
 * run state machine; every other layer only reads these shapes or calls the
 * `modes.*` Host RPCs with them.
 */
import type { ModeBudget, ModeComposition, ModeDefinition, ModeDiagnostic, ModeIcon } from "../mode-definition.js";

export type ModeRunState =
  | "running"
  | "waiting"
  | "paused"
  | "budget_exhausted"
  | "finished"
  | "stopped";

/** Why a `waiting` run waits. */
export type ModeRunWaitReason = "approval" | "retries" | "turn_end" | "error" | "blocked";

/** Builtin Goal keeps the session permission; other `host` turns run at most
 * `accept-edits`. User and approval turns keep the session permission. */
export type ModeTurnOrigin = "user" | "approval" | "host";

export const MODE_RUN_OPEN_STATES: readonly ModeRunState[] = ["running", "waiting", "paused", "budget_exhausted"];

export function isModeRunOpen(state: ModeRunState): boolean {
  return MODE_RUN_OPEN_STATES.includes(state);
}

/** Model-submitted evidence, not an independent verification of its truth. */
export type ModeCompletionReport = {
  status: "completed" | "blocked";
  outcomes: Array<{ criterion: string; outcome: "met" | "unmet" | "unverified"; evidence: string }>;
  remainingWork: string[];
  blockerReason?: string;
};

export type ModeWorkflowDecision =
  | { kind: "approval"; artifactId: string; artifactRevision: number; expiresAtMs: number }
  | { kind: "start"; artifactId: string; artifactRevision: number }
  | { kind: "start"; artifactId?: never; artifactRevision?: never };

export type ModeArtifactVersion = { artifactId: string; revision: number; content: string };
export const MODE_REJECTION_FEEDBACK_MAX_BYTES = 4096;
export type ModeRevisionContext = { artifact: ModeArtifactVersion; feedback?: string };

/** Host-only inputs granted to a specific claim; never part of run notifications. */
export type ModeWorkflowInputs = {
  request?: string;
  objective?: string;
  history?: string[];
  artifacts?: Record<string, string>;
  approved?: Record<string, ModeArtifactVersion>;
  /** Rejected output sent only to the stage selected by the rejection edge. */
  revisionContext?: ModeRevisionContext;
};

export type ModeStageUsage = ModeRunBudget & {
  roundsCompleted: number;
  tokensUsed: number;
  arrival?: "onPass" | "onUnmet";
};

export type ModeRun = {
  id: string;
  sessionId: string;
  modeId: string;
  parentRunId?: string;
  nestedKind?: "staged" | "single";
  snapshotHash: string;
  /** Current objective. Composition retains the original request separately. */
  input: string;
  stageId: string;
  stageUsage?: ModeStageUsage;
  state: ModeRunState;
  waitReason?: ModeRunWaitReason;
  workflowDecision?: ModeWorkflowDecision;
  /** Presentation and objective binding frozen with the run's definition. */
  composition?: ModeComposition;
  /** Read-only metadata from the frozen workflow, not the live catalog. */
  details?: {
    multiRound: boolean;
    objectiveEditable: boolean;
    acceptance?: string;
    mayInitializeAcceptance?: true;
    gates: { kind: "require" | "check" | "approve"; artifactId: string; headings: string[]; check?: string }[];
  };
  /** Last gate or turn failure shown to the user. */
  lastError?: string;
  /** Last submitted stage report; exit gates still decide successful completion. */
  completionReport?: ModeCompletionReport;
  revision: number;
  activeTurnId?: string;
  activeOrigin?: ModeTurnOrigin;
  roundsCompleted: number;
  /** Current logical workflow round; null between rounds, omitted for legacy accounting. */
  currentRound?: number | null;
  tokensUsed: number;
  /** Accumulated active time; legacy hosts may omit it. */
  elapsedMs?: number;
  /** Epoch milliseconds of the current active interval, absent while frozen. */
  activeSinceMs?: number;
  maxTurns: number | null;
  maxTokens: number | null;
  /** Workspace-relative artifact paths resolved for this run. */
  artifactPaths: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
};

export type ModeRunResult = { run: ModeRun | null; hasStageTransition?: true; ptcSnapshot?: ModeDefinition };
export type ModeOpenRunsResult = { runs: ModeRun[] };
export type ModeControlResult = ModeSettleResult & { interruptTurnId?: string };

/** `modes.start` / `modes.claimTurn` answer. `enteredStage` is true for the
 * first claim after the run entered `run.stageId`. */
export type ModeClaimResult = {
  claimed: boolean;
  run: ModeRun | null;
  enteredStage: boolean;
  /** Snapshot the run executes; the runtime never re-reads the user file. */
  definition?: ModeDefinition;
  /** Acceptance criteria read in the same transaction as a legacy Goal claim. */
  goalAcceptance?: string;
  goalAcceptanceRevision?: number;
  workflowInputs?: ModeWorkflowInputs;
};

/** Outcome of `modes.completeStage` and `modes.gateResult`. */
export type ModeStageOutcome =
  | { status: "failed"; gateIndex: number; message: string; retriesLeft: number; run: ModeRun }
  | { status: "run"; gateIndex: number; command: string; timeoutMinutes: number; run: ModeRun }
  | { status: "awaiting_approval"; unmetReason?: string; run: ModeRun }
  | { status: "advanced"; nextStageId: string; run: ModeRun }
  | { status: "goto"; nextStageId: string; message: string; run: ModeRun }
  | { status: "blocked"; message: string; run: ModeRun }
  | { status: "finished"; unmetReason?: string; run: ModeRun };

export type ModeSettleResult = { run: ModeRun | null; continue: boolean; stageTransition?: true; resumedParent?: ModeRun };

/** `stop` ends the run and interrupts its active turn; `remove` ends the run
 * and lets that turn finish in the mode the session returns to. */
export type ModeControlAction = "pause" | "pauseAfterTurn" | "interrupt" | "resume" | "stop" | "remove";

/** Frozen run and stage shown when the user presses Composer Stop. */
export type ModeInterruptTarget = {
  runId: string;
  stageId: string;
  expectedRevision: number;
  turnId?: string;
};

/** A run budget; `null` is unlimited. Same range as a definition budget. */
export type ModeRunBudget = { maxTurns: number | null; maxTokens: number | null };

/** `modes.update`: edit an open run. Both fields apply from the next claim. */
export type ModeUpdateRequest = {
  sessionId: string;
  runId: string;
  expectedRevision: number;
  input?: string;
  acceptance?: string;
  budget?: ModeRunBudget;
};
export type ModeResolveAction = "approve" | "reject" | "start";

export type ModeControlRequest = {
  sessionId: string;
  runId: string;
  expectedRevision: number;
  action: ModeControlAction;
};

export type ModeResolveRequest = {
  sessionId: string;
  runId: string;
  expectedRevision: number;
  action: ModeResolveAction;
  /** Required for composed artifact review decisions and starts bound to an approved artifact. */
  artifactRevision?: number;
  /** Optional user feedback for a versioned rejection, not an authorization. */
  feedback?: string;
};


export type ModeReviewArtifactRequest = { sessionId: string; runId: string; artifactRevision: number };
export type ModeReviewArtifactResult = { artifact: ModeArtifactVersion };
/** Trusted per-turn context Electron main hands the sidecar for a run turn. */
export type ModeTurnContext = {
  runId: string;
  stageId: string;
  origin: ModeTurnOrigin;
  enteredStage: boolean;
  input: string;
  artifactPaths: Record<string, string>;
  /** Durable acceptance criteria frozen for this turn. */
  goalAcceptance?: string;
  mayInitializeGoalAcceptance?: true;
  goalAcceptanceRevision?: number;
  workflowInputs?: ModeWorkflowInputs;
  workflowBudget?: ModeRunBudget & { roundsCompleted: number; tokensUsed: number; stageUsage?: ModeStageUsage };
};

/** A builtin has one catalog slot. The selection never changes its enabled flag. */
export type BuiltinOverrideInfo = {
  selection: "legacy" | "builtin";
  status: "valid" | "invalid";
  /** Opaque identity of the configuration the user reviewed. */
  fingerprint: string;
  notice: boolean;
  legacy?: ModeBudget;
  builtin: ModeBudget;
};

/** Renderer-facing catalog entry. Unavailable entries carry diagnostics. */
export type ModeCatalogEntry = {
  override?: BuiltinOverrideInfo;
  icon?: ModeIcon,
  id: string;
  label: string;
  description: string;
  source: "builtin" | "user";
  staged: boolean;
  /** Number of declared stages in the parsed definition, when available. */
  stageCount?: number;
  /** A next branch targets a declared stage, including itself; absent on older catalogs. */
  hasStageTransition?: true;
  available: boolean;
  /** The shipped definition can be enabled or disabled, but not edited. */
  readOnly?: true;
  /** Independent of document validity; false excludes the mode from new chat input. */
  enabled: boolean;
  /** A user document outside a builtin's folder that claims its id; reported, not loaded. */
  reserved?: boolean;
  /**
   * A builtin with an override document at `filePath`. The override is in
   * effect unless the catalog reports errors for that file.
   */
  customized?: boolean;
  filePath?: string;
};

export type ModeCatalog = {
  modes: ModeCatalogEntry[];
  diagnostics: ModeDiagnostic[];
  /** Global definitions root shown in settings. */
  directory: string;
};

/**
 * `builtin` marks a builtin id. Its `source` is the override document when
 * `filePath` is set, and the shipped definition otherwise.
 */
export type ModeDocumentReadResult = { id: string; source: string; filePath?: string; builtin: boolean };

export type LegacyModeCompatibility = { path: string; issue: "run" | "ask" | "loop" | "retry" | "permission" };
export type ModeAuthoringAdvice = {
  path: string;
  kind: "historyInputMissing" | "historyOutputMissing" | "unlimitedLastTurn" | "selfLoopObjective" | "unlimitedLastStageTurn";
};

export type ModeDocumentValidation = {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** Read-only, normalized draft for local simulation. No runtime claim or private resources. */
  simulation?: ModeDefinition;
  /** Read-only migration diagnostics; they do not change validity or execution. */
  legacyCompatibility?: LegacyModeCompatibility[];
  /** Informational only. These combinations may be intentional. */
  advice?: ModeAuthoringAdvice[];
};

export type ModeWriteOptions = {
  /** Reject an existing mode instead of updating it on a draft's first save. */
  createOnly?: boolean;
};

export type ModeDocumentWriteRequest = ModeWriteOptions & { id: string; source: string };

/**
 * `mode.yaml` bundle surface (issue #2544).
 *
 * A mode directory with `mode.yaml` is one copyable unit: the map names the
 * mode's prompt document and its private subagent documents by relative path.
 * Electron main reads them; the renderer only ever sees texts keyed by the
 * relative reference the map declared, so it can never address a file outside
 * the mode directory.
 */
export type ModeBundleContents = {
  /** `mode.yaml` text. */
  source: string;
  /** Text of the document `promptFile` names. */
  prompt: string;
  /** Private subagent documents keyed by their relative reference. */
  agents: Record<string, string>;
};

/** A whole bundle write: nothing is written unless every reference resolves. */
export type ModeBundleWriteRequest = ModeBundleContents & ModeWriteOptions & { id: string };

/** Copy a mode directory; a bundle copy keeps valid relative references. */
export type ModeCopyRequest = { fromId: string; toId: string };

/**
 * The only mode-level fields the settings page edits in place. Both live in
 * `mode.yaml`; neither changes a running delegation.
 */
export type ModeBundleSettingsRequest = {
  id: string;
  includeGlobalSubagents?: boolean;
  /** Local skill ids switched off for this mode only. */
  disabledSkills?: string[];
};

/** One private skill as Settings lists it: read-only identity plus its switch. */
export type ModeSkillSummary = { id: string; name: string; enabled: boolean };

/**
 * `modesSkills`: the mode's own `skills/` folder and what the host found in it.
 * `exists: false` means the folder has not been created yet; the page offers to
 * create it by opening it.
 */
export type ModeSkillsResult = {
  modeId: string;
  directory: string;
  exists: boolean;
  skills: ModeSkillSummary[];
};

/** `modesSkillsOpen`: the folder that was handed to the OS file manager. */
export type ModeSkillsOpenResult = { directory: string };

export type ModesChangedEvent = { sessionId: string; run: ModeRun | null };
