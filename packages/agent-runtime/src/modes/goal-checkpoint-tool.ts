/**
 * `GoalCheckpoint`: the model's "there is work left, but not now" signal for a
 * Goal run (issue #1995 layer 2). host-core owns the goal, its deadline and the
 * run state machine; this tool hands it the progress note and, optionally, the
 * delay after which the Host may resume the goal on its own, then ends the turn.
 *
 * It is registered only while this turn holds a claim of the builtin Goal mode,
 * so no other mode can park a run through it.
 */
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { ModeTurnContext } from "@pi-desktop/shared";
import type { RuntimeHost } from "../host-client.js";
import { GOAL_HANDOFF } from "../background-handoff.js";

export const GOAL_CHECKPOINT_TOOL_NAME = "GoalCheckpoint";

/** Longest progress note the Host accepts. */
export const GOAL_CHECKPOINT_NOTE_MAX_CHARS = 2_000;
/** Bounds of `resumeInMinutes`, mirrored by host-core. */
export const GOAL_CHECKPOINT_MIN_MINUTES = 1;
export const GOAL_CHECKPOINT_MAX_MINUTES = 1_440;

/** Host errors after which the turn no longer holds the run. */
const TERMINAL_HOST_ERRORS = new Set(["GOAL_NOT_FOUND", "MODE_RUN_NOT_FOUND", "MODE_RUN_CLOSED"]);

type CheckpointParams = { note?: string; resumeInMinutes?: number };

type ToolResult = AgentToolResult<unknown> & { isError?: boolean; terminate?: boolean };

export type GoalCheckpointToolDeps = {
  host: RuntimeHost;
  sessionId: string;
  /** The claimed run turn, or undefined when this turn holds no claim. */
  context: () => { turnId: string; modeTurn: ModeTurnContext } | undefined;
  /** Ask the agent loop to end the turn at the next boundary. */
  endTurn: () => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textResult(
  text: string,
  details: unknown,
  extra: { isError?: boolean; terminate?: boolean } = {},
): ToolResult {
  return { content: [{ type: "text", text }], details, ...extra };
}

/** Why the model's arguments are unusable, or the parsed arguments. */
export function parseGoalCheckpointParams(value: unknown): CheckpointParams | string {
  if (!isRecord(value)) return "expected { note?, resumeInMinutes? }";
  const unknownKey = Object.keys(value).find((key) => key !== "note" && key !== "resumeInMinutes");
  if (unknownKey) return `unknown argument "${unknownKey}"`;
  const params: CheckpointParams = {};
  if (value.note !== undefined) {
    if (typeof value.note !== "string") return "note must be a string";
    const note = value.note.trim();
    if ([...note].length > GOAL_CHECKPOINT_NOTE_MAX_CHARS) {
      return `note is longer than ${GOAL_CHECKPOINT_NOTE_MAX_CHARS} characters`;
    }
    if (note) params.note = note;
  }
  if (value.resumeInMinutes !== undefined) {
    const minutes = value.resumeInMinutes;
    if (
      typeof minutes !== "number" ||
      !Number.isSafeInteger(minutes) ||
      minutes < GOAL_CHECKPOINT_MIN_MINUTES ||
      minutes > GOAL_CHECKPOINT_MAX_MINUTES
    ) {
      return `resumeInMinutes must be a whole number between ${GOAL_CHECKPOINT_MIN_MINUTES} and ${GOAL_CHECKPOINT_MAX_MINUTES}`;
    }
    params.resumeInMinutes = minutes;
  }
  return params;
}

function hostErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const nested = isRecord(error.data) ? error.data.errorCode : undefined;
  if (typeof nested === "string") return nested;
  return typeof error.errorCode === "string" ? error.errorCode : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Model-facing text of a successful checkpoint. */
export function describeCheckpoint(minutes: number | undefined): string {
  if (minutes === undefined) {
    return "Checkpoint recorded. This turn ends now and the goal stays active without a timer: it resumes when the user or the Host starts the next turn.";
  }
  const unit = minutes === 1 ? "minute" : "minutes";
  return `Checkpoint recorded. This turn ends now; the Host resumes the goal in about ${minutes} ${unit} unless the user acts first.`;
}

export function createGoalCheckpointTool(deps: GoalCheckpointToolDeps): AgentTool {
  return {
    name: GOAL_CHECKPOINT_TOOL_NAME,
    label: "Checkpoint goal",
    description:
      "Park the goal for an external condition or a user decision with no automatic delivery. Do not checkpoint for pending Task reports or automatic Bash results; end this turn with a short progress update instead. Pass a progress note and optionally resumeInMinutes so the Host comes back on its own. Do not use for ordinary progress or instead of CompleteStage when the acceptance criteria are met.",
    parameters: Type.Object({
      note: Type.Optional(
        Type.String({ description: "Short summary of the progress this turn made." }),
      ),
      resumeInMinutes: Type.Optional(
        Type.Integer({
          minimum: GOAL_CHECKPOINT_MIN_MINUTES,
          maximum: GOAL_CHECKPOINT_MAX_MINUTES,
          description:
            "Minutes after which the Host may resume the goal on its own. Omit it to wait for the user.",
        }),
      ),
    }),
    executionMode: "sequential",
    execute: async (_toolCallId, rawParams) => {
      const context = deps.context();
      if (!context) {
        return textResult(
          `${GOAL_CHECKPOINT_TOOL_NAME} is available only in a turn of an open goal run.`,
          { errorCode: "MODE_CLAIM_MISMATCH" },
          { isError: true },
        );
      }
      const params = parseGoalCheckpointParams(rawParams);
      if (typeof params === "string") {
        return textResult(`${GOAL_CHECKPOINT_TOOL_NAME}: ${params}.`, { errorCode: "INVALID_ARGUMENT" }, {
          isError: true,
        });
      }
      const { turnId, modeTurn } = context;
      try {
        await deps.host.call("goals.checkpoint", {
          sessionId: deps.sessionId,
          runId: modeTurn.runId,
          turnId,
          ...(params.note ? { note: params.note } : {}),
          ...(params.resumeInMinutes !== undefined ? { resumeInMinutes: params.resumeInMinutes } : {}),
        });
      } catch (error) {
        const errorCode = hostErrorCode(error) ?? "GOAL_CHECKPOINT_FAILED";
        if (errorCode === "GOAL_BACKGROUND_PENDING") {
          if (deps.context()?.turnId === turnId) deps.endTurn();
          return textResult(GOAL_HANDOFF, { errorCode }, { terminate: true });
        }
        const terminal = TERMINAL_HOST_ERRORS.has(errorCode);
        // Only a missing goal or run ends the turn: any other failure keeps it
        // alive so the model can report the real state instead of vanishing.
        if (terminal && deps.context()?.turnId === turnId) deps.endTurn();
        const message = `${GOAL_CHECKPOINT_TOOL_NAME} failed (${errorCode}): ${errorMessage(error)}`;
        return textResult(
          terminal
            ? `${message}\nThis turn no longer holds an open goal run. It ends now; report the state to the user.`
            : `${message}\nThe turn continues; do not retry the same checkpoint.`,
          { errorCode },
          { isError: true, ...(terminal ? { terminate: true } : {}) },
        );
      }
      deps.endTurn();
      return textResult(describeCheckpoint(params.resumeInMinutes), {
        checkpoint: { runId: modeTurn.runId, resumeInMinutes: params.resumeInMinutes ?? null },
      }, { terminate: true });
    },
  };
}
