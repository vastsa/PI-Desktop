import { describe, expect, it, vi } from "vitest";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import { substituteModeVariables, type ModeTurnContext } from "@pi-desktop/shared";
import { composedBuiltin } from "../builtin-composed-modes.js";
import type { RuntimeHost } from "../host-client.js";
import { DesktopAgentRuntime } from "../runtime.js";
import { parseModeLaunchParams, parseModePromptTurn } from "./mode-params.js";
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

describe("composed GoalCheckpoint in the Runtime", () => {
  const goal = composedBuiltin("goal").definition;
  const agent = composedBuiltin("agent").definition;
  const custom = { ...goal, id: "delivery", source: "user" as const };
  const work = goal.stages[0]!;
  const finish = { ...work.composition!, onUnmet: undefined };
  const repeat = { ...custom, composition: { ...custom.composition!, rulesVersion: undefined },
    stages: [{ ...work, composition: { ...finish, output: { artifact: "evidence", history: true } }, loop: true }] };
  const keyed = { ...custom, stages: [{ ...work, composition: { ...finish, gateIds: ["evidence"],
    unmetById: { evidence: { stage: "work", approval: "none" as const } } } }] };
  const unbound = {
    ...repeat,
    composition: { ...repeat.composition, objective: false },
    stages: repeat.stages.map((stage) => ({ ...stage, composition: { ...stage.composition, inputs: ["request" as const] } })),
  };
  const inspect = { ...custom, stages: [{ ...work, permission: "contract" as const }] };
  const single = { ...custom, stages: [{ ...work, composition: finish, loop: false }] };

  it.each([
    ["declared stage transition", goal, true, false],
    ["legacy repeat without a transition", repeat, true, false],
    ["gate-specific retry", keyed, true, false],
    ["paused claim", keyed, true, true],
    ["readonly stage", inspect, false, false],
    ["single round", single, false, false],
    ["repeat without an objective", unbound, false, false],
    ["ordinary Agent", agent, false, false],
  ] as const)("enforces the live claim for %s", async (_label, definition, allowed, pause) => {
    const call = vi.fn(async (_method: string, _params?: unknown) => undefined);
    const runtime = new DesktopAgentRuntime({
      host: { call: call as RuntimeHost["call"] },
      sessionId: "session-1",
      mode: definition.id,
      modeDefinition: definition,
      provider: {
        id: "local", name: "Local", baseUrl: "https://example.invalid/v1", modelId: "test", apiKey: "",
        authKind: "none", supportsReasoning: false, supportedThinkingLevels: [],
      },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      thinkingLevel: "off",
      onEvent: vi.fn(),
    });
    const { agent: modelAgent } = runtime as unknown as { agent: Agent };
    const registered = () => modelAgent.state.tools.find((tool) => tool.name === GOAL_CHECKPOINT_TOOL_NAME);
    const retained: AgentTool[] = [];
    try {
      expect(registered()).toBeUndefined();
      const launch = parseModeLaunchParams({ mode: definition.id, modeDefinition: definition });
      const modeTurn = parseModePromptTurn({
        ...TURN,
        artifactPaths: Object.fromEntries(definition.artifacts.map(({ id, path }) => [id, substituteModeVariables(path, { runId: TURN.runId })])),
        workflowInputs: definition.composition?.objective ? { objective: TURN.input } : { request: TURN.input },
        workflowBudget: { ...definition.budget, roundsCompleted: 0, tokensUsed: 0 },
      }, launch);
      vi.spyOn(modelAgent, "prompt").mockImplementation(async () => {
        const checkpoint = registered();
        expect(Boolean(checkpoint)).toBe(allowed);
        if (!checkpoint) return;
        retained.push(checkpoint);
        if (pause) {
          expect(runtime.modeTurnNotice({ action: "closeout", runId: TURN.runId, turnId: "turn-1" })).toEqual({ applied: true });
          expect(registered()).toBeUndefined();
          await expect(checkpoint.execute("checkpoint", {})).rejects.toThrow("not allowed");
        } else {
          const result = (await checkpoint.execute("checkpoint", { note: "Waiting for verification", resumeInMinutes: 15 })) as Result;
          expect(result.terminate).toBe(true);
        }
      });
      await runtime.prompt({ text: TURN.input, modeTurn }, "prompt-1", "turn-1");
      expect(registered()).toBeUndefined();
      for (const checkpoint of retained) await expect(checkpoint.execute("stale-checkpoint", {})).rejects.toThrow("not allowed");
      expect(call.mock.calls.filter(([method]) => method === "goals.checkpoint")).toEqual(allowed && !pause ? [
        ["goals.checkpoint", { sessionId: "session-1", runId: TURN.runId, turnId: "turn-1", note: "Waiting for verification", resumeInMinutes: 15 }],
      ] : []);
    } finally {
      await runtime.dispose();
    }
  });
});
