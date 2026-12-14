/** Runtime validation of the v2 fields in trusted Main/Host snapshots. */
import {
  BUILTIN_MODE_IDS, MODE_CHECKS, MODE_GUIDANCE, MODE_GUIDANCE_CONDITIONS, MODE_GUIDANCE_LIMIT, MODE_ICONS, MODE_LIMITS, MODE_OVERLAYS,
  MODE_INTERRUPT_POLICIES, MODE_REJECTION_FEEDBACK_MAX_BYTES, isModeId,
  type ModeDefinition, type ModeStageComposition, type ModeTurnContext, type ModeWorkflowInputs,
} from "@pi-desktop/shared";

const ARTIFACT_BYTES = 256 * 1024;
const INPUT_BYTES = 100_000;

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
    && workflowRecord(value, ["entry", "objective", "ui"])
    && isModeId(value.entry) && stages.has(value.entry) && typeof value.objective === "boolean"
    && workflowRecord(value.ui, ["icon", "overlays"])
    && includes(MODE_ICONS, value.ui.icon)
    && listOf(value.ui.overlays, (overlay) => includes(MODE_OVERLAYS, overlay), MODE_OVERLAYS.length);
}

function destinationIsValid(value: unknown, stages: ReadonlySet<string>): boolean {
  return value === "finish" || (workflowRecord(value, ["stage", "approval"])
    && isModeId(value.stage) && stages.has(value.stage) && (value.approval === "manual" || value.approval === "none"));
}

export function workflowStageProblem(
  stage: Record<string, unknown>, root: Record<string, unknown>, stages: ReadonlySet<string>,
  artifacts: ReadonlySet<string>, snapshots: ReadonlySet<string>,
): string | undefined {
  const value = stage.composition;
  if (!workflowRecord(value, ["inputs", "output", "guidance", "roundReplyFallback", "onPass", "onUnmet", "onInterrupt"])) return "composition is invalid";
  if (!listOf(value.inputs, (input) => input === "request" || input === "history"
    || (input === "objective" && root.objective === true)
    || (typeof input === "string" && input.startsWith("approved:") && snapshots.has(input.slice(9))), 32)) return "composition.inputs are invalid";
  const output = value.output;
  if (!workflowRecord(output, ["artifact", "history"]) || typeof output.history !== "boolean"
    || (output.artifact !== undefined && (!isModeId(output.artifact) || !artifacts.has(output.artifact)))) return "composition.output is invalid";
  if (typeof value.roundReplyFallback !== "boolean"
    || !guidanceIsValid(value.guidance)) return "composition.guidance is invalid";
  if (stage.next !== undefined || !destinationIsValid(value.onPass, stages)
    || (value.onUnmet !== undefined && (!destinationIsValid(value.onUnmet, stages)
       || !Array.isArray(stage.exit) || !stage.exit.length))) return "composition.next is invalid";
  if (value.onInterrupt !== undefined && !includes(MODE_INTERRUPT_POLICIES, value.onInterrupt)) return "composition.onInterrupt is invalid";
  if (!Array.isArray(stage.exit)) return "exit is invalid";
  for (const [index, gate] of stage.exit.entries()) {
    if (!workflowRecord(gate) || !isModeId(gate.artifact) || !artifacts.has(gate.artifact)) return "exit is invalid";
    if (snapshots.has(gate.artifact) && output.artifact !== gate.artifact) return "exit snapshot must be this stage's output";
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
  if (!workflowRecord(raw, ["request", "objective", "history", "approved", "revisionContext"])) return undefined;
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
  if (Object.hasOwn(raw, "revisionContext")) {
    const context = raw.revisionContext;
    if (!workflowRecord(context, ["artifact", "feedback"])) return undefined;
    const artifact = context.artifact;
    if (!workflowRecord(artifact, ["artifactId", "revision", "content"]) || !isModeId(artifact.artifactId)
      || !integer(artifact.revision, 1) || !text(artifact.content, ARTIFACT_BYTES)) return undefined;
    const isRevisionTarget = definition.stages.some((source) => {
      const target = source.composition?.onUnmet;
      return target && target !== "finish" && target.stage === stageId
        && source.exit.some((gate) => gate.kind === "approve" && gate.artifact === artifact.artifactId);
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
  if (!workflowRecord(raw, ["roundsCompleted", "tokensUsed", "maxTurns", "maxTokens"])
      || !integer(raw.roundsCompleted) || !integer(raw.tokensUsed)
      || !(raw.maxTurns === null || integer(raw.maxTurns, 1) && raw.maxTurns <= MODE_LIMITS.maxTurns)
      || !(raw.maxTokens === null || integer(raw.maxTokens, 1))) return undefined;
  return { roundsCompleted: raw.roundsCompleted, tokensUsed: raw.tokensUsed, maxTurns: raw.maxTurns, maxTokens: raw.maxTokens };
}
