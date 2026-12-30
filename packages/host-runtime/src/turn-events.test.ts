import { describe, expect, it } from "vitest";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { AgentEventEnvelope, UiMessage } from "@pi-desktop/shared";
import { TurnEventPipeline } from "./turn-events.js";

it("keeps the host alive until a streaming checkpoint finishes during disposal", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hostDisposed = false;
  let saved: UiMessage | undefined;
  const pipeline = new TurnEventPipeline({
    getHost: () => ({ async call<T>(method: string, params: unknown): Promise<T> {
      expect(method).toBe("session.saveInflightMessage");
      started.resolve();
      await release.promise;
      expect(hostDisposed).toBe(false);
      saved = (params as { message: UiMessage }).message;
      return {} as T;
    } }),
    ownership: { activeTurnId: () => "turn", isStaleTerminalEvent: () => false, finishTurn: async () => undefined },
    emit: () => undefined,
    log: () => undefined,
  });
  const message: UiMessage = {
    id: "reply", role: "assistant", content: "Migration step completed",
    status: "streaming", createdAt: "2026-10-27T00:00:00Z",
  };
  pipeline.handle({ sessionId: "session", turnId: "turn", ts: 1,
    event: { type: "message_update", message } });
  await started.promise;
  const disposing = pipeline.dispose().then(() => { hostDisposed = true; });
  try {
    await nextTurn();
    expect(hostDisposed).toBe(false);
  } finally {
    release.resolve();
    await disposing;
  }
  expect(saved).toMatchObject({ id: "reply", content: message.content });
  expect(hostDisposed).toBe(true);
});

for (const delegate of [false, true]) {
  describe(`nested tool persistence (${delegate ? "delegate" : "root"})`, () => {
    it("retains tool nesting without changing Task ownership", async () => {
      const written: Array<{ message: UiMessage; turnId: string }> = [];
      const emitted: AgentEventEnvelope[] = [];
      const finished: string[] = [];
      const pipeline = new TurnEventPipeline({
        getHost: () => ({
          async call<T>(method: string, params: unknown): Promise<T> {
            if (method === "session.appendMessage") {
              written.push(params as { message: UiMessage; turnId: string });
            }
            return {} as T;
          },
        }),
        ownership: {
          activeTurnId: () => "turn-1",
          isStaleTerminalEvent: () => false,
          finishTurn: async (sessionId) => { finished.push(sessionId); },
        },
        emit: (event) => emitted.push(event),
        log: () => undefined,
      });
      const lineage = {
        nestedParentToolCallId: "code-1",
        ...(delegate ? { parentToolCallId: "task-1", agentName: "reader" } : {}),
      };
      pipeline.handle({
        sessionId: "s", turnId: "turn-1", ts: 1_000, ...lineage,
        event: { type: "tool_start", toolCallId: "read-1", toolName: "Read", args: { path: "a.ts" } },
      });
      pipeline.handle({
        sessionId: "s", turnId: "turn-1", ts: 1_100, ...lineage,
        event: { type: "tool_end", toolCallId: "read-1", result: "contents" },
      });
      await pipeline.dispose();
      expect(written).toHaveLength(1);
      expect(written[0]?.turnId).toBe("turn-1");
      expect(written[0]?.message).toMatchObject({ toolCallId: "read-1", ...lineage });
      expect(written[0]?.message.parentToolCallId).toBe(delegate ? "task-1" : undefined);
      expect(finished).toEqual([]);
      const completed = emitted.find((envelope) => envelope.event.type === "message_end");
      expect(completed?.nestedParentToolCallId).toBe("code-1");
      expect(completed?.parentToolCallId).toBe(delegate ? "task-1" : undefined);
    });
  });
}


describe("usage ledger ingress", () => {
  it("unions child reports and parent aggregates, replays idempotently, and isolates late turns", async () => {
    const writes: Array<{ method: string; params: unknown }> = [];
    const pipeline = new TurnEventPipeline({
      getHost: () => ({ async call<T>(method: string, params: unknown): Promise<T> {
        writes.push({ method, params }); return {} as T;
      } }),
      ownership: { activeTurnId: () => "new-turn", isStaleTerminalEvent: () => false, finishTurn: async () => undefined },
      emit: () => undefined, log: () => undefined,
    });
    const child = { operationId: "request-child", usageOrigin: "pi" as const, inputTokens: 10, outputTokens: 2, totalTokens: 12 };
    const classifier = { ...child, operationId: "classifier" };
    const event = { sessionId: "s", turnId: "new-turn", parentToolCallId: "task-1", nestedParentToolCallId: "code-1", ts: 1,
      event: { type: "usage" as const, usage: child } };
    pipeline.handle(event);
    pipeline.handle(event);
    pipeline.handle({ ...event, event: { type: "message_end", message: { id: "child", role: "assistant", content: "done", createdAt: "2026-09-30", usage: child } } });
    pipeline.handle({ sessionId: "s", turnId: "new-turn", ts: 2, event: { type: "turn_end", subagentUsage: {
      inputTokens: 20, outputTokens: 4, totalTokens: 24, aggregation: "aggregate", operations: [child, classifier],
    } } });
    pipeline.handle({ ...event, turnId: "old-turn", event: { type: "usage", usage: { ...child, operationId: "late" } } });
    expect(pipeline.takeTurnUsage("s")?.totalTokens).toBe(24);
    await pipeline.dispose();
    expect(writes.filter((write) => write.method === "session.recordUsage")).toHaveLength(5);
    expect(writes.at(-1)?.params).toMatchObject({ turnId: "old-turn", usage: { operationId: "late" } });
  });
});

it("does not confirm steering persistence when the append collides on message id", async () => {
  const outcomes: boolean[] = [];
  const emitted: AgentEventEnvelope[] = [];
  const pipeline = new TurnEventPipeline({
    getHost: () => ({
      async call<T>(): Promise<T> {
        throw new Error("UNIQUE constraint failed: messages.id");
      },
    }),
    ownership: { activeTurnId: () => "turn-1", isStaleTerminalEvent: () => false, finishTurn: async () => undefined },
    emit: (event) => emitted.push(event),
    steeringPersistence: (_sessionId, _messageId, persisted) => outcomes.push(persisted),
    log: () => undefined,
  });
  pipeline.handle({
    sessionId: "s", turnId: "turn-1", ts: 1,
    event: {
      type: "message_end",
      message: {
        id: "steer-1", role: "user", content: "also", createdAt: "2026-09-30T00:00:00.000Z",
        status: "complete", steering: true,
      },
    },
  });
  await pipeline.dispose();
  expect(outcomes).toEqual([false]);
  expect(emitted.some((envelope) => envelope.event.type === "user_message_persisted")).toBe(false);
});

it("logs only the failed event's own turn and allowlisted preparation source", async () => {
  const logs: Array<Record<string, unknown> | undefined> = [];
  const finished: string[] = [];
  const emitted: AgentEventEnvelope[] = [];
  const pipeline = new TurnEventPipeline({
    getHost: () => null,
    ownership: {
      activeTurnId: () => "live",
      isStaleTerminalEvent: (envelope) => envelope.turnId !== "live",
      finishTurn: async (_sessionId, _status, _code, { turnId }) => { finished.push(turnId); },
    },
    emit: (envelope) => emitted.push(envelope),
    log: (_level, message, data) => {
      if (message === "agent turn failed") logs.push(data);
    },
  });
  const cases = [
    { turnId: "old", code: "INTERNAL", details: { origin: "local", phase: "request-preparation", source: "system-transcript-write" }, source: "system-transcript-write" },
    { turnId: undefined, code: "INTERNAL", details: { origin: "local", phase: "request-preparation", source: "plugin-authorization" }, source: "plugin-authorization" },
    { turnId: "live", code: "INTERNAL", details: { origin: "local", phase: "request-preparation", source: "adapter-request-preparation", cause: "synthetic-private-text" }, source: "adapter-request-preparation" },
    { turnId: "old", code: "INTERNAL", details: { origin: "local", phase: "request-preparation", source: "synthetic-private-text" } },
    { turnId: "old", code: "INTERNAL", details: { origin: "local", phase: "context-validation", source: "plugin-authorization" } },
    { turnId: "old", code: "INTERNAL", details: { origin: "provider", phase: "request-preparation", source: "plugin-authorization" } },
    { turnId: "old", code: "NETWORK_ERROR", details: { origin: "local", phase: "request-preparation", source: "plugin-authorization" } },
    { turnId: "old", code: "INTERNAL", details: undefined },
  ] as const;
  for (const { turnId, code, details } of cases) {
    pipeline.handle({ sessionId: "s", turnId, ts: 1, event: {
      type: "error", error: { code, message: "Local request preparation failed.", retriable: false, details },
    } });
  }
  await pipeline.dispose();
  expect(logs.map((entry) => entry?.turnId)).toEqual(cases.map((entry) => entry.turnId));
  expect(logs.map((entry) => entry?.details)).toEqual(cases.map((entry) =>
    "source" in entry ? { origin: "local", phase: "request-preparation", source: entry.source } : undefined,
  ));
  expect(JSON.stringify(logs)).not.toContain("synthetic-private-text");
  expect(finished).toEqual(["live"]);
  expect(emitted.map((envelope) => envelope.turnId)).toEqual(["live"]);
});
