/** Runtime validation of the v2 fields in trusted Main/Host snapshots. */
import {
  BUILTIN_MODE_IDS, MODE_CHECKS, MODE_GUIDANCE, MODE_GUIDANCE_CONDITIONS, MODE_GUIDANCE_LIMIT, MODE_ICONS, MODE_LIMITS, MODE_OVERLAYS,
  MODE_INTERRUPT_POLICIES, MODE_REJECTION_FEEDBACK_MAX_BYTES, isModeId,
  type ModeDefinition, type ModeStageComposition, type ModeTurnContext, type ModeWorkflowInputs,
} from "@pi-desktop/shared";

const ARTIFACT_BYTES = 256 * 1024;
const INPUT_BYTES = 100_000;
const LEGACY_STAGE_KEYS = ["inputs", "output", "guidance", "roundReplyFallback", "onPass", "onUnmet", "onInterrupt"];
const CURRENT_STAGE_KEYS = [...LEGACY_STAGE_KEYS, "gateIds", "passById", "unmetById", "unmetWait", "objective", "budget"];
const RESERVED_GATE_IDS = new Set(["all", "default", "stage", "approval", "start", "constructor", "prototype"]);

export function isWorkflowStageId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-zA-Z0-9-]{0,39}$/.test(value);
}

export function workflowRecord(value: unknown, keys?: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (!keys || Object.keys(value).every((key) => keys.includes(key)));
}

function includes(values: readonly string[], value: unknown): value is string {
  return typeof value === "string" && values.includes(value);
}

function listOf(value: unknown, accepts: (entry: unknown) => boolean, limit: number): boolean {
  return Array.isArray(value) && value.length <= limit && new Set(value).size === value.length && value.every(accepts);
}

function integer(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function text(value: unknown, bytes: number): value is string {
  return typeof value === "string" && Buffer.byteLength(value) <= bytes;
}

function guidanceIsValid(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > MODE_GUIDANCE_LIMIT) return false;
  const registered = new Set<string>();
  let customBytes = 0;
  for (const entry of value) {
    if (includes(MODE_GUIDANCE, entry)) {
      if (registered.has(entry)) return false;
      registered.add(entry);
    } else {
      if (!workflowRecord(entry, ["text", "when"]) || typeof entry.text !== "string" || !entry.text.trim()
        || (entry.when !== undefined && !includes(MODE_GUIDANCE_CONDITIONS, entry.when))) return false;
      customBytes += Buffer.byteLength(entry.text);
    }
  }
  return customBytes <= MODE_LIMITS.promptBytes;
}

export function workflowRootIsValid(value: unknown, id: string, source: unknown, stages: ReadonlySet<string>): boolean {
  return source === (includes(BUILTIN_MODE_IDS, id) ? "builtin" : "user")
    && workflowRecord(value, ["entry", "objective", "ui", "rulesVersion"])
    && (value.rulesVersion === undefined || value.rulesVersion === 2)
    && typeof value.entry === "string" && stages.has(value.entry) && typeof value.objective === "boolean"
    && workflowRecord(value.ui, ["icon", "overlays"])
    && includes(MODE_ICONS, value.ui.icon)
    && listOf(value.ui.overlays, (overlay) => includes(MODE_OVERLAYS, overlay), MODE_OVERLAYS.length);
}

function destinationIsValid(value: unknown, stages: ReadonlySet<string>): boolean {
  return value === "finish" || (workflowRecord(value, ["stage", "approval"])
    && typeof value.stage === "string" && stages.has(value.stage) && (value.approval === "manual" || value.approval === "none"));
}

function artifactReference(value: unknown, prefix: string, artifacts: ReadonlySet<string>): boolean {
  return typeof value === "string" && value.startsWith(prefix) && artifacts.has(value.slice(prefix.length));
}

function workingReference(value: unknown, artifacts: ReadonlySet<string>, snapshots: ReadonlySet<string>): boolean {
  return artifactReference(value, "artifact:", artifacts) && !artifactReference(value, "artifact:", snapshots);
}

function validRulesStage(
  stage: Record<string, unknown>, composition: Record<string, unknown>, exits: unknown[],
  stages: ReadonlySet<string>, artifacts: ReadonlySet<string>, snapshots: ReadonlySet<string>, bindsObjective: boolean,
): boolean {
  if (stage.loop !== false || (Array.isArray(stage.onEnter) && stage.onEnter.length !== 0)
    || (Array.isArray(stage.onCompaction) && stage.onCompaction.length !== 0)) return false;
  const { gateIds, passById, unmetById, unmetWait, objective, budget } = composition;
  if (unmetWait !== undefined && (unmetWait !== true || composition.onUnmet !== undefined || exits.length === 0)) return false;
  if (objective !== undefined && (!bindsObjective || !(objective === "fromRequest"
    || workingReference(objective, artifacts, snapshots) || artifactReference(objective, "approved:", snapshots)
    || (workflowRecord(objective, ["text"]) && text(objective.text, INPUT_BYTES) && objective.text.trim())))) return false;
  if (budget !== undefined && (!workflowRecord(budget, ["maxTurns", "maxTokens"])
    || !(budget.maxTurns === null || integer(budget.maxTurns, 1) && budget.maxTurns <= MODE_LIMITS.maxTurns)
    || !(budget.maxTokens === null || integer(budget.maxTokens, 1)))) return false;
  const ids = new Set<string>();
  if (gateIds !== undefined) {
    if (!Array.isArray(gateIds) || gateIds.length !== exits.length) return false;
    for (const id of gateIds) {
      if (id === null) continue;
      if (!isModeId(id) || RESERVED_GATE_IDS.has(id) || ids.has(id)) return false;
      ids.add(id);
    }
  }
  const branchesValid = (branches: unknown, allowWait: boolean) => branches === undefined
    || (workflowRecord(branches) && Object.entries(branches).every(([id, destination]) =>
      ids.has(id) && ((allowWait && destination === "wait") || destinationIsValid(destination, stages))));
  return branchesValid(passById, false) && branchesValid(unmetById, true);
}

export function workflowStageProblem(
  stage: Record<string, unknown>, root: Record<string, unknown>, stages: ReadonlySet<string>,
  artifacts: ReadonlySet<string>, snapshots: ReadonlySet<string>,
): string | undefined {
  const value = stage.composition;
  const current = root.rulesVersion === 2;
  if (!workflowRecord(value, current ? CURRENT_STAGE_KEYS : LEGACY_STAGE_KEYS)) return "composition is invalid";
  if (!listOf(value.inputs, (input) => input === "request" || input === "history"
    || (input === "objective" && root.objective === true)
    || artifactReference(input, "approved:", snapshots)
    || (current && workingReference(input, artifacts, snapshots)), 32)) return "composition.inputs are invalid";
  const output = value.output;
  if (!workflowRecord(output, current ? ["artifacts", "history", "reply"] : ["artifact", "history"])
    || typeof output.history !== "boolean"
    || (current ? typeof output.reply !== "boolean"
      || !listOf(output.artifacts, (id) => typeof id === "string" && artifacts.has(id), MODE_LIMITS.artifacts)
      : output.artifact !== undefined && (!isModeId(output.artifact) || !artifacts.has(output.artifact)))) return "composition.output is invalid";
  if (typeof value.roundReplyFallback !== "boolean" || !guidanceIsValid(value.guidance)) return "composition.guidance is invalid";
  if (stage.next !== undefined || !destinationIsValid(value.onPass, stages)
    || (value.onUnmet !== undefined && (!destinationIsValid(value.onUnmet, stages)
       || !Array.isArray(stage.exit) || !stage.exit.length))) return "composition.next is invalid";
  if (value.onInterrupt !== undefined && !includes(MODE_INTERRUPT_POLICIES, value.onInterrupt)) return "composition.onInterrupt is invalid";
  if (!Array.isArray(stage.exit)) return "exit is invalid";
  if (current && !validRulesStage(stage, value, stage.exit, stages, artifacts, snapshots, root.objective === true)) return "composition rules are invalid";
  for (const [index, gate] of stage.exit.entries()) {
    if (!workflowRecord(gate) || !isModeId(gate.artifact) || !artifacts.has(gate.artifact)) return "exit is invalid";
    if (snapshots.has(gate.artifact) && (Array.isArray(output.artifacts)
      ? !output.artifacts.includes(gate.artifact) : output.artifact !== gate.artifact)) return "exit snapshot must be this stage's output";
    if (gate.kind === "approve") {
      if (!workflowRecord(gate, ["kind", "artifact"]) || !snapshots.has(gate.artifact) || index !== stage.exit.length - 1) return "approval gate is invalid";
    } else if (gate.kind === "check") {
      if (!workflowRecord(gate, ["kind", "name", "artifact"]) || !includes(MODE_CHECKS, gate.name)) return "registered check is invalid";
    } else if (gate.kind !== "require" || !workflowRecord(gate, ["kind", "artifact", "onFail"])
      || !workflowRecord(gate.onFail, ["retries"]) || gate.onFail.retries !== 0) return "exit is invalid";
  }
  for (const injects of [stage.onEnter, stage.onCompaction]) {
    if (Array.isArray(injects) && injects.some((inject) => workflowRecord(inject) && typeof inject.artifact === "string" && snapshots.has(inject.artifact))) return "snapshot content requires an approved input";
  }
  return undefined;
}

export function readWorkflowInputs(
  raw: unknown, stage: ModeStageComposition, definition: ModeDefinition, stageId: string,
): ModeWorkflowInputs | undefined {
  if (!workflowRecord(raw, ["request", "objective", "history", "approved", "artifacts", "revisionContext"])) return undefined;
  const expected = new Set<string>(stage.inputs);
  const result: ModeWorkflowInputs = {};
  for (const key of ["request", "objective"] as const) {
    const value = raw[key];
    if (expected.has(key)) {
      if (!text(value, INPUT_BYTES)) return undefined;
      result[key] = value;
    } else if (Object.hasOwn(raw, key)) return undefined;
  }
  if (Object.hasOwn(raw, "history")) {
    if (!expected.has("history") || !Array.isArray(raw.history) || raw.history.length > 8
      || !raw.history.every((entry): entry is string => text(entry, 8192))) return undefined;
    result.history = raw.history;
  }
  const approved = stage.inputs.filter((input) => input.startsWith("approved:")).map((input) => input.slice(9));
  if (approved.length) {
    const versions = raw.approved;
    if (!workflowRecord(versions, approved)) return undefined;
    result.approved = {};
    for (const id of approved) {
      const version = versions[id];
      if (!workflowRecord(version, ["artifactId", "revision", "content"]) || version.artifactId !== id
        || !integer(version.revision, 1) || !text(version.content, ARTIFACT_BYTES)) return undefined;
      result.approved[id] = { artifactId: id, revision: version.revision, content: version.content };
    }
  } else if (Object.hasOwn(raw, "approved")) return undefined;
  const working = stage.inputs.filter((input) => input.startsWith("artifact:")).map((input) => input.slice(9));
  if (working.length) {
    const material = raw.artifacts;
    if (!workflowRecord(material, working)) return undefined;
    const granted: Record<string, string> = {};
    for (const id of working) {
      const content = material[id];
      if (!Object.hasOwn(material, id) || !text(content, ARTIFACT_BYTES)) return undefined;
      granted[id] = content;
    }
    result.artifacts = granted;
  } else if (Object.hasOwn(raw, "artifacts")) return undefined;
  if (Object.hasOwn(raw, "revisionContext")) {
    const context = raw.revisionContext;
    if (!workflowRecord(context, ["artifact", "feedback"])) return undefined;
    const artifact = context.artifact;
    if (!workflowRecord(artifact, ["artifactId", "revision", "content"]) || !isModeId(artifact.artifactId)
      || !integer(artifact.revision, 1) || !text(artifact.content, ARTIFACT_BYTES)) return undefined;
    const isRevisionTarget = definition.stages.some((source) => {
      const config = source.composition;
      const approvalIndex = source.exit.findIndex((gate) => gate.kind === "approve" && gate.artifact === artifact.artifactId);
      if (!config || approvalIndex < 0) return false;
      const gateId = config.gateIds?.[approvalIndex];
      const target = (gateId ? config.unmetById?.[gateId] : undefined) ?? config.onUnmet;
      return typeof target === "object" && target.stage === stageId;
    });
    if (!isRevisionTarget) return undefined;
    const feedback = context.feedback;
    if (feedback !== undefined && !text(feedback, MODE_REJECTION_FEEDBACK_MAX_BYTES)) return undefined;
    result.revisionContext = {
      artifact: { artifactId: artifact.artifactId, revision: artifact.revision, content: artifact.content },
      ...(feedback === undefined ? {} : { feedback }),
    };
  }
  return result;
}

export function readWorkflowBudget(raw: unknown): ModeTurnContext["workflowBudget"] {
  if (!workflowRecord(raw, ["roundsCompleted", "tokensUsed", "maxTurns", "maxTokens", "stageUsage"])
      || !integer(raw.roundsCompleted) || !integer(raw.tokensUsed)
      || !(raw.maxTurns === null || integer(raw.maxTurns, 1) && raw.maxTurns <= MODE_LIMITS.maxTurns)
      || !(raw.maxTokens === null || integer(raw.maxTokens, 1))) return undefined;
  const result: NonNullable<ModeTurnContext["workflowBudget"]> = {
    roundsCompleted: raw.roundsCompleted, tokensUsed: raw.tokensUsed, maxTurns: raw.maxTurns, maxTokens: raw.maxTokens,
  };
  if (raw.stageUsage !== undefined) {
    const stage = raw.stageUsage;
    if (!workflowRecord(stage, ["roundsCompleted", "tokensUsed", "maxTurns", "maxTokens", "arrival"])
      || !integer(stage.roundsCompleted) || stage.roundsCompleted > raw.roundsCompleted
      || !integer(stage.tokensUsed) || stage.tokensUsed > raw.tokensUsed
      || !(stage.maxTurns === null || integer(stage.maxTurns, 1) && stage.maxTurns <= MODE_LIMITS.maxTurns)
      || !(stage.maxTokens === null || integer(stage.maxTokens, 1))
      || (stage.arrival !== undefined && stage.arrival !== "onPass" && stage.arrival !== "onUnmet")) return undefined;
    result.stageUsage = { roundsCompleted: stage.roundsCompleted, tokensUsed: stage.tokensUsed,
      maxTurns: stage.maxTurns, maxTokens: stage.maxTokens, ...(stage.arrival ? { arrival: stage.arrival } : {}) };
  }
  return result;
}
