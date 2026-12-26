import { describe, expect, it, vi } from "vitest";
import type { ModeTurnContext } from "@pi-desktop/shared";
import {
  GOAL_CHECKPOINT_TOOL_NAME,
  createGoalCheckpointTool,
  parseGoalCheckpointParams,
} from "./goal-checkpoint-tool.js";

const TURN: ModeTurnContext = {
  runId: "run-1",
  stageId: "work",
  origin: "host",
  enteredStage: false,
  input: "Make checkout work",
  artifactPaths: { goal: ".pi/goals/run-1.md" },
};

type Harness = {
  host: { call: ReturnType<typeof vi.fn> };
  endTurn: ReturnType<typeof vi.fn>;
  tool: ReturnType<typeof createGoalCheckpointTool>;
};

function harness(
  answers: unknown[] = [{ goal: { sessionId: "session-1" }, run: { id: "run-1" } }],
  options: { claimed?: boolean } = {},
): Harness {
  const queue = [...answers];
  const host = {
    call: vi.fn(async () => {
      const next = queue.shift();
      if (next instanceof Error) throw next;
      if (next === undefined) throw new Error("unexpected host call");
      return next;
    }),
  };
  const endTurn = vi.fn();
  const tool = createGoalCheckpointTool({
    host: host as never,
    sessionId: "session-1",
    context: () => (options.claimed === false ? undefined : { turnId: "turn-1", modeTurn: TURN }),
    endTurn,
  });
  return { host, endTurn, tool };
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => block.text ?? "").join("\n");
}

type Result = { isError?: boolean; terminate?: boolean; content: Array<{ type: string; text?: string }> };

describe(GOAL_CHECKPOINT_TOOL_NAME, () => {
  it.each([{}, { resumeInMinutes: 5 }])("hands off without parking when automatic results are pending: %o", async params => {
    const { tool, endTurn } = harness([Object.assign(new Error("pending"), { errorCode: "GOAL_BACKGROUND_PENDING" })]);
    const result = await tool.execute("call-1", params);
    expect(result).toMatchObject({ terminate: true, details: { errorCode: "GOAL_BACKGROUND_PENDING" } });
    expect(text(result)).toContain("No completion or checkpoint was recorded");
    expect(endTurn).toHaveBeenCalledOnce();
  });

  it("hands the progress note and the resume window to goals.checkpoint and ends the turn", async () => {
    const { host, tool, endTurn } = harness();
    const result = (await tool.execute("call-1", {
      note: "  build running  ",
      resumeInMinutes: 15,
    })) as Result;

    expect(host.call).toHaveBeenCalledWith("goals.checkpoint", {
      sessionId: "session-1",
      runId: "run-1",
      turnId: "turn-1",
      note: "build running",
      resumeInMinutes: 15,
    });
    expect(text(result)).toContain("resumes the goal in about 15 minutes");
    expect(result.terminate).toBe(true);
    expect(endTurn).toHaveBeenCalledTimes(1);
  });

  it("asks for no timer when the model does not give one", async () => {
    const { host, tool } = harness();
    const result = (await tool.execute("call-1", { note: "waiting on the user" })) as Result;

    expect(host.call).toHaveBeenCalledWith("goals.checkpoint", {
      sessionId: "session-1",
      runId: "run-1",
      turnId: "turn-1",
      note: "waiting on the user",
    });
    expect(text(result)).toContain("without a timer");
  });

  it.each([
    [{ resumeInMinutes: 0 }, "resumeInMinutes"],
    [{ resumeInMinutes: 1_441 }, "resumeInMinutes"],
    [{ resumeInMinutes: 1.5 }, "resumeInMinutes"],
    [{ note: "x".repeat(2_001) }, "note"],
    [{ note: 3 }, "note"],
    [{ wait: true }, "unknown argument"],
  ])("refuses %j before any Host call", async (params, expected) => {
    const { host, tool, endTurn } = harness();
    const result = (await tool.execute("call-1", params)) as Result;

    expect(host.call).not.toHaveBeenCalled();
    expect(endTurn).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(expected);
  });

  it("is inert outside a turn of an open goal run", async () => {
    const { host, tool } = harness(undefined, { claimed: false });
    const result = (await tool.execute("call-1", { note: "progress" })) as Result;

    expect(host.call).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("only in a turn of an open goal run");
  });

  it("ends the turn when the Host has no active goal to checkpoint", async () => {
    const { tool, endTurn } = harness([
      Object.assign(new Error("GOAL_NOT_FOUND"), { errorCode: "GOAL_NOT_FOUND" }),
    ]);
    const result = (await tool.execute("call-1", { note: "progress" })) as Result;

    expect(result.isError).toBe(true);
    expect(result.terminate).toBe(true);
    expect(text(result)).toContain("GOAL_NOT_FOUND");
    expect(endTurn).toHaveBeenCalledTimes(1);
  });

  it("keeps the turn when the Host rejects the arguments", async () => {
    const { tool, endTurn } = harness([
      Object.assign(new Error("GOAL_INVALID_ARGUMENT: note is too long"), {
        data: { errorCode: "GOAL_INVALID_ARGUMENT" },
      }),
    ]);
    const result = (await tool.execute("call-1", { note: "progress" })) as Result;

    expect(result.isError).toBe(true);
    expect(result.terminate).toBeUndefined();
    expect(text(result)).toContain("GOAL_INVALID_ARGUMENT");
    expect(endTurn).not.toHaveBeenCalled();
  });

  it("parses a whole-minute window and drops a blank note", () => {
    expect(parseGoalCheckpointParams({ note: "   ", resumeInMinutes: 1 })).toEqual({
      resumeInMinutes: 1,
    });
    expect(parseGoalCheckpointParams({})).toEqual({});
  });
});
