import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentEventEnvelope,
  ExpertConfirmationRequest,
  SessionSummary,
  SessionTaskSlot,
} from "@pi-desktop/shared";
import { createEventsSlice } from "./events-slice";
import { useExpertsStore } from "../../features/experts/experts-store";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";

function makeConfirmation(
  overrides: Partial<ExpertConfirmationRequest> = {},
): ExpertConfirmationRequest {
  return {
    confirmationId: "conf-bg-1",
    sessionId: "sess-bg",
    turnId: "turn-1",
    checkId: "release-gate",
    pluginId: "acme.release",
    expertId: "release-guard",
    expertLabel: "Release Guard",
    expertVersion: "1.0.0",
    kind: "expert_confirmation",
    title: "Confirm production tag?",
    summary: "All smoke checks passed.",
    actions: [{ id: "approve", label: "Approve", variant: "primary" }],
    status: "pending",
    createdAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeSession(id: string, task: SessionTaskSlot = { kind: "none" }): SessionSummary {
  return {
    id,
    title: id,
    mode: "agent",
    baseMode: "agent",
    task,
    messageCount: 1,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  } as SessionSummary;
}

describe("events-slice background and active Expert/Task routing", () => {
  beforeEach(() => {
    useExpertsStore.setState({
      catalog: [],
      catalogProjectPath: null,
      resolutions: {},
      confirmationsBySession: {},
      dismissedInterruptedBySession: {},
    });
  });

  function setup(activeSessionId: string) {
    let state = {
      activeSessionId,
      sessions: [makeSession("sess-active"), makeSession("sess-bg")],
      agentStatuses: {},
      runningSessions: {},
      pendingPermissions: [],
      pendingAsks: [],
      pendingPlans: {},
      planCheckpoints: {},
      messages: [],
      isRunning: false,
      refreshSessions: vi.fn(async () => undefined),
      showToast: vi.fn(),
    } as unknown as AppState;

    const notifyInteractivePrompt = vi.fn();
    const runtime = {
      liveSessionTranscripts: new Set<string>(),
      sessionTranscriptCache: new Map(),
      cacheBackgroundTranscriptEvent: vi.fn(),
      removeToolStart: vi.fn(),
      getToolStart: vi.fn(),
      recordToolStart: vi.fn(),
    } as unknown as SessionRuntime;

    const set = (updater: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => {
      const patch = typeof updater === "function" ? updater(state) : updater;
      state = { ...state, ...patch };
    };
    const get = () => state;

    const slice = createEventsSlice({
      get,
      set: set as never,
      runtime,
      withoutRecordKey: <T,>(record: Record<string, T>, key: string) => {
        const next = { ...record };
        delete next[key];
        return next;
      },
      sessionModeForPlanningState: vi.fn(),
      openPlanArtifact: vi.fn(),
      notifyInteractivePrompt,
      flushPendingSessionConfiguration: vi.fn(async () => undefined),
      assistantErrorMessage: vi.fn(),
      withCompactionMark: vi.fn((_m, mark) => mark),
    });
    state = { ...state, ...slice };

    return {
      getState: () => state,
      slice,
      notifyInteractivePrompt,
      runtime,
    };
  }

  it("handles expert_confirmation_request, expert_confirmation_resolved, and session_task_changed for background sessions", () => {
    const { getState, slice, notifyInteractivePrompt } = setup("sess-active");
    const request = makeConfirmation({ sessionId: "sess-bg", confirmationId: "conf-bg-1" });

    // 1. Background session receives expert_confirmation_request.
    slice.handleAgentEvent({
      sessionId: "sess-bg",
      turnId: "turn-1",
      ts: Date.now(),
      event: { type: "expert_confirmation_request", request },
    } as AgentEventEnvelope);

    expect(useExpertsStore.getState().confirmationsBySession["sess-bg"]).toHaveLength(1);
    expect(useExpertsStore.getState().confirmationsBySession["sess-bg"]?.[0]?.status).toBe("pending");
    expect(notifyInteractivePrompt).toHaveBeenCalledWith("sess-bg", "ask", {
      question: request.title,
    });

    // 2. Background session receives expert_confirmation_resolved.
    slice.handleAgentEvent({
      sessionId: "sess-bg",
      turnId: "turn-1",
      ts: Date.now(),
      event: {
        type: "expert_confirmation_resolved",
        confirmationId: "conf-bg-1",
        status: "resolved",
        actionId: "approve",
        note: "ship it",
      },
    } as AgentEventEnvelope);

    const resolved = useExpertsStore.getState().confirmationsBySession["sess-bg"]?.[0];
    expect(resolved?.status).toBe("resolved");
    expect(resolved?.selectedActionId).toBe("approve");
    expect(resolved?.note).toBe("ship it");

    // 3. Background session receives session_task_changed.
    const nextTask: SessionTaskSlot = { kind: "goal", phase: "running" };
    slice.handleAgentEvent({
      sessionId: "sess-bg",
      turnId: "turn-1",
      ts: Date.now(),
      event: { type: "session_task_changed", task: nextTask },
    } as AgentEventEnvelope);

    expect(getState().sessions.find((s) => s.id === "sess-bg")?.task).toEqual(nextTask);
    expect(getState().sessions.find((s) => s.id === "sess-active")?.task).toEqual({
      kind: "none",
    });
  });

  it("continues handling the same Expert and Task events for the active session", () => {
    const { getState, slice, notifyInteractivePrompt } = setup("sess-active");
    const request = makeConfirmation({ sessionId: "sess-active", confirmationId: "conf-act-1" });

    slice.handleAgentEvent({
      sessionId: "sess-active",
      turnId: "turn-2",
      ts: Date.now(),
      event: { type: "expert_confirmation_request", request },
    } as AgentEventEnvelope);
    expect(useExpertsStore.getState().confirmationsBySession["sess-active"]?.[0]?.confirmationId).toBe(
      "conf-act-1",
    );
    expect(notifyInteractivePrompt).toHaveBeenCalledWith("sess-active", "ask", {
      question: request.title,
    });

    const planTask: SessionTaskSlot = {
      kind: "plan",
      phase: "writing",
      filePath: ".pi/plan/demo.md",
    };
    slice.handleAgentEvent({
      sessionId: "sess-active",
      turnId: "turn-2",
      ts: Date.now(),
      event: { type: "session_task_changed", task: planTask },
    } as AgentEventEnvelope);
    expect(getState().sessions.find((s) => s.id === "sess-active")?.task).toEqual(planTask);
  });
});
