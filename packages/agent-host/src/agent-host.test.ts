import { describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  AgentEventEnvelope,
  AskToolResolution,
  RacpEventEnvelope,
  RacpItemSummary,
  UiMessage,
} from "@pi-desktop/shared";

import { AgentHost, hashInput } from "./agent-host.js";
import type { ApprovalPort, PendingToolRequest } from "./approvals.js";
import {
  MemoryQueueStore,
  QUEUED_MODE_INTERLUDE,
  TRUSTED_MODE_ORIGIN,
  TRUSTED_BACKGROUND_CONTINUATION,
  type Clock,
  type IdSource,
  type Principal,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
  type TurnStartRequest,
  type TurnSteerRequest,
} from "./ports.js";

class FixedClock implements Clock {
  constructor(public current = Date.parse("2026-09-10T00:00:00.000Z")) {}
  now(): number {
    return this.current;
  }
}

class SeqIds implements IdSource {
  private counter = 0;
  next(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter}`;
  }
}

class FakeRuntime implements RuntimePort {
  prompts: TurnStartRequest[] = [];
  steers: TurnSteerRequest[] = [];
  stops: string[] = [];
  aborts: Array<{ sessionId: string; turnId?: string }> = [];
  inputs: AskToolResolution[] = [];
  private counter = 0;
  promptOverride?: (request: TurnStartRequest) => Promise<{ turnId: string }>;
  queuedTurnDisposition?: RuntimePort["queuedTurnDisposition"];
  failNext = false;
  /** When true, `steer` refuses so the promoted block must fall back. */
  refuseSteers = false;
  async prompt(request: TurnStartRequest): Promise<{ turnId: string }> {
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error("runtime rejected"), { code: "AGENT_UNAVAILABLE" });
      throw Object.assign(new Error("runtime rejected"), { code: "AGENT_UNAVAILABLE" });
    }
    this.prompts.push(request);
    if (this.promptOverride) return this.promptOverride(request);
    this.counter += 1;
    return { turnId: `rt_${this.counter}` };
  }

  async steer(request: TurnSteerRequest): Promise<{ accepted: boolean }> {
    if (this.refuseSteers) return { accepted: false };
    this.steers.push(request);
    return { accepted: true };
  }
  async stop(sessionId: string): Promise<{ requested: boolean }> {
    this.stops.push(sessionId);
    return { requested: true };
  }
  async abort(sessionId: string, turnId?: string): Promise<void> {
    this.aborts.push({ sessionId, turnId });
  }
  async respondInput(resolution: AskToolResolution): Promise<void> {
    this.inputs.push(resolution);
  }
}

class FakeSessions implements SessionPort {
  summaries = new Map<string, SessionSummary>();
  items: RacpItemSummary[] = [];
  historyReads = 0;
  async get(sessionId: string): Promise<SessionSummary | null> {
    return this.summaries.get(sessionId) ?? null;
  }
  async history(): Promise<{ items: RacpItemSummary[]; hasMore: boolean }> {
    this.historyReads += 1;
    return { items: this.items, hasMore: false };
  }
}

class FakeApprovals implements ApprovalPort {
  tool: Array<{ requestId: string; decision: string }> = [];
  contract: Array<Record<string, unknown>> = [];
  pending: PendingToolRequest[] = [];
  async resolveTool(requestId: string, decision: "allow-once" | "allow-session" | "deny"): Promise<void> {
    this.tool.push({ requestId, decision });
  }
  async resolveContract(input: Record<string, unknown>): Promise<void> {
    this.contract.push(input);
  }
  async listPendingTools(sessionId?: string): Promise<PendingToolRequest[]> {
    return this.pending.filter((request) => !sessionId || request.sessionId === sessionId);
  }
}

const owner: Principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };
const controller: Principal = { subject: "phone", roles: ["controller"] };
const approver: Principal = { subject: "reviewer", roles: ["approver"] };
const viewer: Principal = { subject: "watcher", roles: ["viewer"] };

function summary(id: string, permissionMode: SessionSummary["permissionMode"] = "ask"): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    projectId: "proj",
    mode: "agent",
    permissionMode,
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  };
}

function message(id: string, content: string, status: UiMessage["status"] = "streaming"): UiMessage {
  return { id, role: "assistant", content, createdAt: "2026-09-10T00:00:00.000Z", status };
}

function envelope(sessionId: string, turnId: string | undefined, event: AgentEvent): AgentEventEnvelope {
  return { sessionId, ...(turnId ? { turnId } : {}), ts: Date.parse("2026-09-10T00:00:01.000Z"), event };
}

function build(options: { permissionMode?: SessionSummary["permissionMode"]; queueStore?: MemoryQueueStore; allowRemoteSessionGrants?: boolean } = {}) {
  const runtime = new FakeRuntime();
  const sessions = new FakeSessions();
  sessions.summaries.set("s1", summary("s1", options.permissionMode));
  const approvals = new FakeApprovals();
  const clock = new FixedClock();
  const host = new AgentHost({
    runtime,
    sessions,
    approvals,
    clock,
    ids: new SeqIds(),
    queueStore: options.queueStore,
    limits: { maxQueuedTurnsPerSession: 2 },
    allowRemoteSessionGrants: options.allowRemoteSessionGrants,
  });
  const received: RacpEventEnvelope[] = [];
  const sub = host.subscribe(viewer, { scope: "session", sessionId: "s1" }, { deliver: (event) => received.push(event), close: () => {} });
  return { runtime, sessions, approvals, clock, host, received, sub };
}

describe("Host-owned delivery previews", () => {
  it("refreshes a held row in place and publishes its cancellation without dispatching", async () => {
    const store = new MemoryQueueStore();
    const entry = { id: "q1", sessionId: "s1", sessionMessageId: "receipt-A", content: "A", principalSubject: "desktop",
      effectivePermissionMode: "ask" as const, createdAt: 10, inputHash: "original" };
    await store.push(entry);
    const { host, runtime, received } = build({ queueStore: store });
    await host.start();
    await store.push({ ...entry, content: "A\n\nB" });
    await host.refreshDeliveries("s1");
    expect(host.queueEntries("s1")).toMatchObject([{ turn: { id: "q1", status: "queued" }, content: "A\n\nB" }]);
    await store.remove("q1");
    await host.refreshDeliveries("s1");
    expect(host.queueEntries("s1")).toEqual([]);
    expect(host.getTurn("q1").status).toBe("canceled");
    expect(received.some(event => event.kind === "turn.canceled")).toBe(true);
    expect(runtime.prompts).toEqual([]);
  });
});

describe("AgentHost ingest", () => {
  it("provides live work state without reading transcript history", async () => {
    const { host, sessions } = build();
    expect(await host.workSnapshot("s1")).toMatchObject({ sessionId: "s1", mode: "agent", state: "idle", queue: [] });
    expect(sessions.historyReads).toBe(0);

    await host.startTurn(owner, { sessionId: "s1", input: { text: "current" }, context: { requestId: "work-1" } });
    await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "later" }, context: { requestId: "work-2" } });
    expect(await host.workSnapshot("s1")).toMatchObject({ state: "running", activeTurnId: "rt_1", queue: [{ position: 1 }] });
    expect(sessions.historyReads).toBe(0);
  });

  it("reconciles only a matching optimistic user item and ignores duplicate, unknown and wrong-turn acknowledgements", async () => {
    const { host, received, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    const optimistic = { ...message("optimistic", "same", "streaming"), role: "user" as const };
    const durable = { ...optimistic, id: "durable", status: "complete" as const };
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: optimistic }));
    host.ingest(envelope("s2", "rt_2", { type: "message_start", message: optimistic }));
    const ack: AgentEvent = { type: "user_message_persisted", optimisticMessageId: "optimistic", message: durable };
    host.ingest(envelope("s1", "other-turn", ack));
    host.ingest(envelope("s1", "rt_1", { ...ack, optimisticMessageId: "unknown" }));
    expect((await host.snapshot("s1")).activeItems).toHaveLength(1);
    host.ingest(envelope("s1", "rt_1", ack));
    host.ingest(envelope("s1", "rt_1", ack));
    expect((await host.snapshot("s1")).activeItems).toEqual([]);
    const completed = received.filter((event) => event.kind === "item.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ sessionId: "s1", turnId: "rt_1", payload: { itemType: "message", itemId: "durable", event: ack } });
    expect(JSON.stringify(completed)).not.toContain("path");
    expect((await host.snapshot("s2")).activeItems.map((item) => item.id)).toEqual(["optimistic"]);
    expect(host.getTurn("rt_1").status).toBe("running");
  });

  it("maps a full turn to durable and ephemeral RACP events", () => {
    const { host, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "Hel"), deltaText: "Hel" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_end", message: message("m1", "Hello", "complete") }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_start", toolCallId: "c1", toolName: "Read", args: { path: "a" } }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_update", toolCallId: "c1", partialResult: "..." }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_end", toolCallId: "c1", result: "ok" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_end" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: ["m1"] }));

    const kinds = received.map((event) => `${event.kind}:${event.sequence ?? "e"}`);
    expect(kinds).toEqual([
      "turn.started:1",
      "turn.activity:e",
      "item.started:2",
      "item.delta:e",
      "item.completed:3",
      "item.started:4",
      "tool.progress:e",
      "item.completed:5",
      "turn.activity:e",
      "turn.completed:6",
      "session.changed:7",
    ]);
    const delta = received.find((event) => event.kind === "item.delta")!;
    expect(delta.afterSequence).toBe(2);
    expect((delta.payload as { event: AgentEvent }).event.type).toBe("message_update");
    expect((received[0]!.payload as { event: AgentEvent }).event).toEqual({ type: "agent_start" });
    expect(received.every((event) => event.epoch === received[0]!.epoch)).toBe(true);
    expect(host.getTurn("rt_1").status).toBe("completed");
  });

  it("keeps active items for the snapshot while streaming and clears them at the end", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "partial text") }));
    const streaming = await host.snapshot("s1");
    expect(streaming.activeTurn?.status).toBe("running");
    expect(streaming.activeItems).toHaveLength(1);
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
    expect(streaming.cursor.sequence).toBe(2);
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }), { interrupted: true });
    const done = await host.snapshot("s1");
    expect(done.activeItems).toEqual([]);
    expect(done.activeTurn).toBeUndefined();
    expect(host.getTurn("rt_1").status).toBe("interrupted");
    expect(done.session.status).toBe("idle");
  });

  it("applies delta-only message_update onto the live item snapshot", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "partial ",
    }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "text",
    }));
    const streaming = await host.snapshot("s1");
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
  });
});

describe("AgentHost turns", () => {
  it("drains an idle explicit enqueue and preserves voice provenance", async () => {
    const { host, runtime } = build({ queueStore: new MemoryQueueStore() });
    const result = await host.enqueueTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-1:operation-1",
      input: {
        text: "Check the login flow",
        userMessageId: "message-1",
        voiceOrigin: { callId: "call-1", operationId: "operation-1" },
      },
      context: { requestId: "voice-enqueue-1" },
    });

    expect(result.turn.status).toBe("running");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]).toMatchObject({
      content: "Check the login flow",
      userMessageId: "message-1",
      voiceOrigin: { callId: "call-1", operationId: "operation-1" },
    });
    expect(host.queueEntries("s1")).toHaveLength(0);
  });

  it("cannot cancel a voice queue entry after dispatch begins while its acknowledgement is pending", async () => {
    const { host, runtime } = build({ queueStore: new MemoryQueueStore() });
    const first = await host.startTurn(owner, {
      sessionId: "s1", input: { text: "first" }, context: { requestId: "first-request" },
    });
    const queued = await host.enqueueTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-1:operation-queued",
      input: { text: "voice follow-up", userMessageId: "voice-message", voiceOrigin: { callId: "call-1", operationId: "operation-queued" } },
      context: { requestId: "queued-request" },
    });
    let acknowledge!: (value: { turnId: string }) => void;
    let entered!: () => void;
    const dispatching = new Promise<void>((resolve) => { entered = resolve; });
    runtime.promptOverride = async () => {
      entered();
      return new Promise((resolve) => { acknowledge = resolve; });
    };
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await dispatching;
    const rejected = expect(host.cancelTurn(owner, queued.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    acknowledge({ turnId: "runtime-voice-queued" });
    await rejected;
    expect(host.getTurn(queued.turn.id).status).toBe("running");
    expect(runtime.prompts.filter((request) => request.userMessageId === "voice-message")).toHaveLength(1);
    expect(runtime.stops).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("serializes same-session admission while independent sessions can start", async () => {
    const { host, runtime, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const starting = new Promise<void>((resolve) => { entered = resolve; });
    const prompt = runtime.prompt.bind(runtime);
    vi.spyOn(runtime, "prompt").mockImplementation(async (request) => {
      if (request.content === "first") {
        entered();
        await gate;
      }
      return prompt(request);
    });
    const first = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "first", sessionMessageId: "m1" }, context: { requestId: "r1" },
    });
    await starting;
    const second = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "second", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    const sibling = await host.startTurn(owner, {
      sessionId: "s2", input: { text: "sibling" }, context: { requestId: "r3" },
    });
    expect(sibling.turn.status).toBe("running");
    release();
    const [started, queued] = await Promise.all([first, second]);
    expect(started.turn.status).toBe("running");
    expect(queued.turn.status).toBe("queued");
    expect(runtime.prompts.filter((request) => request.sessionId === "s1").map((request) => request.sessionMessageId)).toEqual(["m1"]);
    expect(host.queueEntries("s1")[0]?.sessionMessageId).toBe("m2");
    host.ingest(envelope("s1", started.turn.id, { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(runtime.prompts.at(-1)?.sessionMessageId).toBe("m2"));
  });

  it("rejects Live admission after the bound workspace identity changes", async () => {
    const { host, sessions, runtime } = build();
    const authorized = JSON.stringify(["project-a", "/workspace/a"]);
    sessions.summaries.set("s1", { ...summary("s1"), workspaceIdentity: JSON.stringify(["project-b", "/workspace/b"]) });

    await expect(host.startTurn(owner, {
      sessionId: "s1",
      expectedWorkspaceIdentity: authorized,
      input: { text: "do not run in the moved workspace", voiceOrigin: { callId: "call-1", operationId: "operation-1" } },
      context: { requestId: "workspace-guard" },
    })).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });

    expect(runtime.prompts).toHaveLength(0);
    expect(host.queueEntries("s1")).toHaveLength(0);
  });

  it("includes collaboration identity in idempotency checks", async () => {
    const { host, runtime } = build();
    const request = {
      sessionId: "s1", idempotencyKey: "delivery", input: { text: "same text", sessionMessageId: "m1" }, context: { requestId: "r1" },
    };
    const [first, same] = await Promise.all([host.startTurn(owner, request), host.startTurn(owner, request)]);
    expect(same.turn.id).toBe(first.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(host.startTurn(owner, { ...request, input: { ...request.input, sessionMessageId: "m2" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("reconciles only the exact session, operation, and user-message identity", async () => {
    const { host } = build();
    const voiceOrigin = { callId: "call-a", operationId: "operation-a" };
    const result = await host.startTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      input: { text: "inspect", userMessageId: "message-a", voiceOrigin },
      context: { requestId: "request-a" },
    });

    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      userMessageId: "message-a",
      voiceOrigin,
    })?.id).toBe(result.turn.id);
    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      userMessageId: "message-other",
      voiceOrigin,
    })).toBeUndefined();
    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      userMessageId: "message-a",
      voiceOrigin: { ...voiceOrigin, operationId: "operation-other" },
    })).toBeUndefined();
  });

  it("cancels a queued collaboration message without dispatching it", async () => {
    const store = new MemoryQueueStore();
    const { host, runtime } = build({ queueStore: store });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "first" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "later", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    expect(await host.cancelSessionMessage(owner, "s1", "unknown")).toBe(false);
    expect(await host.cancelSessionMessage(owner, "s1", "m2")).toBe(true);
    expect(host.getTurn(second.turn.id).status).toBe("canceled");
    expect(await store.listAll()).toEqual([]);
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((request) => request.content)).toEqual(["first"]);
  });

  it("starts immediately, applies the ceiling, and honors idempotency", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const started = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r1" },
    });
    expect(started.turn.status).toBe("running");
    expect(started.turn.effectivePermissionMode).toBe("ask");
    expect(runtime.prompts[0]!.effectivePermissionMode).toBe("ask");
    // The Host, not the runtime's session read, enforces this bound.
    expect(runtime.prompts[0]!.permissionCeiling).toBe("ask");
    const again = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r2" },
    });
    expect(again.turn.id).toBe(started.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(
      host.startTurn(controller, { sessionId: "s1", idempotencyKey: "k1", input: { text: "other" }, context: { requestId: "r3" } }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("exempts the paired desktop from the ceiling and rejects stale revisions", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    await expect(
      host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 9 } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 0 } });
    expect(started.turn.effectivePermissionMode).toBe("auto");
    expect(runtime.prompts[0]!.permissionCeiling).toBeUndefined();
    expect(runtime.prompts[0]!.principal.subject).toBe("desktop");
    await expect(host.startTurn(viewer, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r" } })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("queues behind an active turn, drains in order, and aliases runtime ids", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await expect(host.startTurn(controller, { sessionId: "s1", input: { text: "two" }, context: { requestId: "r2" } })).rejects.toMatchObject({
      code: "AGENT_BUSY",
    });
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r3" } });
    expect(queued.turn.status).toBe("queued");
    expect(queued.turn.queuePosition).toBe(1);
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r4" } });
    expect(third.turn.queuePosition).toBe(2);
    await expect(
      host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "four" }, context: { requestId: "r5" } }),
    ).rejects.toMatchObject({ code: "AGENT_BUSY", details: { queueFull: true } });
    expect(received.filter((event) => event.kind === "turn.queued")).toHaveLength(2);
    const snapshot = await host.snapshot("s1");
    expect(snapshot.queuedTurns.map((turn) => turn.queuePosition)).toEqual([1, 2]);
    expect(snapshot.session.queuedTurnIds).toEqual([queued.turn.id, third.turn.id]);

    const canceled = await host.cancelTurn(controller, third.turn.id);
    expect(canceled.status).toBe("canceled");
    expect(received.some((event) => event.kind === "turn.canceled")).toBe(true);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    host.ingest(envelope("s1", "rt_2", { type: "agent_start" }));
    const started = received.filter((event) => event.kind === "turn.started");
    expect(started.map((event) => event.turnId)).toEqual([first.turn.id, queued.turn.id]);
    expect(host.getTurn(queued.turn.id).status).toBe("running");
    await host.interruptTurn(controller, queued.turn.id);
    expect(runtime.aborts).toEqual([{ sessionId: "s1", turnId: "rt_2" }]);
    await host.stopTurn(controller, queued.turn.id);
    expect(runtime.stops).toEqual(["s1"]);
  });

  it("keeps automatic job continuations behind active work and queued user input", async () => {
    const { host, runtime } = build({ permissionMode: "ask" });
    const origin = { id: "job", host: {} };
    const params = { [TRUSTED_BACKGROUND_CONTINUATION]: origin, sessionId: "s1", input: { text: "job result" }, context: { requestId: "completion-1" } };
    const started = await host.startTurn(owner, params);
    expect(runtime.prompts[0]![TRUSTED_BACKGROUND_CONTINUATION]).toBe(origin);
    expect(runtime.prompts[0]!.effectivePermissionMode).toBe("ask");
    host.ingest(envelope("s1", started.turn.id, { type: "agent_start" }));
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "new user task" }, context: { requestId: "user-first" } });
    await expect(host.startTurn(owner, { ...params, admission: "queue" })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    await expect(host.enqueueTurn(owner, params)).rejects.toMatchObject({ code: "AGENT_BUSY" });
    expect(runtime.prompts).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(params))[TRUSTED_BACKGROUND_CONTINUATION]).toBeUndefined();
  });

  it("passes a trusted mode origin to the runtime and never queues a mode continuation", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const started = await host.startTurn(owner, {
      [TRUSTED_MODE_ORIGIN]: "host",
      sessionId: "s1",
      input: { text: "continue" },
      context: { requestId: "c1" },
    });
    expect(runtime.prompts[0]![TRUSTED_MODE_ORIGIN]).toBe("host");
    host.ingest(envelope("s1", started.turn.id, { type: "agent_start" }));
    // A busy session rejects the continuation instead of queueing it.
    await expect(host.startTurn(owner, {
      [TRUSTED_MODE_ORIGIN]: "host",
      sessionId: "s1",
      admission: "queue",
      input: { text: "continue" },
      context: { requestId: "c2" },
    })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    // Queued user input goes first, even when the session goes idle.
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "user" }, context: { requestId: "u1" } });
    await expect(host.enqueueTurn(owner, {
      [TRUSTED_MODE_ORIGIN]: "host",
      sessionId: "s1",
      input: { text: "continue" },
      context: { requestId: "c3" },
    })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    // A JSON copy cannot carry the origin.
    const copied = JSON.parse(JSON.stringify({ [TRUSTED_MODE_ORIGIN]: "host", content: "x" })) as Record<PropertyKey, unknown>;
    expect(copied[TRUSTED_MODE_ORIGIN]).toBeUndefined();
    expect(runtime.prompts.filter((prompt) => prompt[TRUSTED_MODE_ORIGIN] === undefined).map((prompt) => prompt.content)).toEqual([]);
  });

  it("does not let a late prompt acknowledgement revive a terminal turn", async () => {
    const { host, runtime } = build();
    runtime.promptOverride = async () => {
      host.ingest(envelope("s1", "runtime-early", { type: "agent_start" }));
      host.ingest(envelope("s1", "runtime-early", { type: "agent_end", messageIds: [] }));
      return { turnId: "runtime-early" };
    };

    const result = await host.startTurn(owner, {
      sessionId: "s1",
      input: { text: "finish quickly" },
      context: { requestId: "prompt-ack-after-terminal" },
    });

    expect(result.turn.status).toBe("completed");
    expect(host.getTurn(result.turn.id).status).toBe("completed");
  });


  it("delivers Send now into the active turn without stopping it or draining ordinary input", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "original task" }, context: { requestId: "initial" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "ordinary follow-up" }, context: { requestId: "queued" } });
    const attachments = [{ kind: "file" as const, path: "/fixture/notes.txt", name: "notes.txt" }];
    const correction = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue",
      input: { text: "correct the plan", userMessageId: "correction-user", attachments },
      context: { requestId: "correction" },
    });
    expect(runtime.steers).toEqual([]);

    await host.prioritizeTurn(owner, correction.turn.id);

    expect(runtime.steers).toEqual([expect.objectContaining({
      sessionId: "s1", turnId: "rt_1", content: "correct the plan",
      userMessageId: "correction-user", attachments,
    })]);
    expect(runtime.stops).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.prompts.map((entry) => entry.content)).toEqual(["original task"]);
    expect(host.getTurn(first.turn.id).status).toBe("running");
    expect(host.getTurn(correction.turn.id).status).toBe("canceled");
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([second.turn.id]);

    host.endTurn("s1", "rt_1", "completed");
    await vi.waitFor(() => expect(runtime.prompts.map((entry) => entry.content)).toEqual(["original task", "ordinary follow-up"]));
    expect(runtime.steers).toHaveLength(1);
  });

  it("folds the rest of the promoted block into the started turn, in click order", async () => {
    const { host, runtime } = build();
    runtime.refuseSteers = true;
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    // Send now on the later row first, then on the earlier one: click order is
    // delivery order.
    await host.prioritizeTurn(controller, third.turn.id);
    await host.prioritizeTurn(controller, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three", "two"]);

    runtime.refuseSteers = false;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // One turn carries both rows: the first click starts it, the second joins it
    // as input.
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "three"]);
    expect(runtime.steers.map((steer) => steer.content)).toEqual(["two"]);
    expect(runtime.steers[0]?.turnId).toBe("rt_2");
    expect(host.queueEntries("s1")).toHaveLength(0);
    // The injected row never runs its own turn.
    expect(host.getTurn(second.turn.id).status).toBe("canceled");
    expect(host.getTurn(third.turn.id).status).toBe("running");
  });

  it("promotes a ledger delivery to its own next turn, never steering its preview", async () => {
    const { host, runtime } = build();
    const active = await host.startTurn(owner, { sessionId: "s1", input: { text: "human" }, context: { requestId: "human" } });
    const report = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "report preview", sessionMessageId: "dispatch" }, context: { requestId: "report" },
    });
    await host.prioritizeTurn(owner, report.turn.id);
    expect(runtime.steers).toEqual([]);
    expect(host.getTurn(report.turn.id).status).toBe("queued");
    host.endTurn("s1", active.turn.id, "completed");
    await vi.waitFor(() => expect(runtime.prompts).toHaveLength(2));
    expect(runtime.prompts[1]?.sessionMessageId).toBe("dispatch");
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("retains queued input whose permission mode differs from the active turn", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "owner task" }, context: { requestId: "owner" } });
    const queued = await host.startTurn(controller, {
      sessionId: "s1", admission: "queue", input: { text: "remote input" }, context: { requestId: "remote" },
    });
    expect(first.turn.effectivePermissionMode).toBe("auto");
    expect(queued.turn.effectivePermissionMode).toBe("ask");

    await host.prioritizeTurn(controller, queued.turn.id);

    expect(runtime.steers).toEqual([]);
    expect(runtime.stops).toEqual([]);
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([queued.turn.id]);
    host.endTurn("s1", "rt_1", "completed");
    await vi.waitFor(() => expect(runtime.prompts).toHaveLength(2));
    expect(runtime.prompts[1]?.effectivePermissionMode).toBe("ask");
    expect(runtime.prompts[0]?.permissionCeiling).toBeUndefined();
    expect(runtime.prompts[1]?.permissionCeiling).toBe("ask");
  });

  it("does not fold a ceiling-bound promoted row into an exempt turn even when the modes match", async () => {
    const store = new MemoryQueueStore();
    const { host, runtime } = build({ permissionMode: "ask", queueStore: store });
    runtime.refuseSteers = true;
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const desktop = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "desktop follow-up" }, context: { requestId: "r2" } });
    const phone = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "phone input" }, context: { requestId: "r3" } });
    // The ceiling survives the durable queue record.
    expect((await store.listAll()).map((record) => record.permissionCeiling)).toEqual([undefined, "ask"]);
    await host.prioritizeTurn(owner, desktop.turn.id);
    await host.prioritizeTurn(controller, phone.turn.id);

    runtime.refuseSteers = false;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Equal modes no longer suffice: the Desktop turn has no Host ceiling.
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "desktop follow-up"]);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([phone.turn.id]);
    host.endTurn("s1", "rt_2", "completed");
    await vi.waitFor(() => expect(runtime.prompts).toHaveLength(3));
    expect(runtime.prompts[2]).toMatchObject({ content: "phone input", permissionCeiling: "ask" });
  });

  it("delivers into an externally started Desktop turn using the stored session mode", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    host.ingest(envelope("s1", "desktop-turn", { type: "agent_start" }));
    const correction = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "correct now" }, context: { requestId: "correction" } });
    await host.prioritizeTurn(owner, correction.turn.id);
    expect(runtime.steers).toEqual([expect.objectContaining({ turnId: "desktop-turn", content: "correct now" })]);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it.each([controller, owner])("keeps remote input queued when promoting into an externally started Desktop turn ($subject)", async (promoter) => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "desktop-turn", { type: "agent_start" }));
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "remote input" }, context: { requestId: "remote" } });
    await host.prioritizeTurn(promoter, queued.turn.id);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([queued.turn.id]);
    expect(runtime.stops).toEqual([]);
  });

  it("preserves boundary delivery for an unpaired controller's Send now", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "remote task" }, context: { requestId: "first" } });
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "remote follow-up" }, context: { requestId: "second" } });
    await host.prioritizeTurn(controller, queued.turn.id);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1")).toHaveLength(1);
    host.endTurn("s1", first.turn.id, "completed");
    await vi.waitFor(() => expect(runtime.prompts.map((entry) => entry.content)).toEqual(["remote task", "remote follow-up"]));
  });

  it("serializes concurrent Send now deliveries without stopping or duplicating input", async () => {
    const { host, runtime } = build();
    await host.startTurn(owner, { sessionId: "s1", input: { text: "original" }, context: { requestId: "original" } });
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "first correction" }, context: { requestId: "first" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "second correction" }, context: { requestId: "second" } });
    let acknowledge!: () => void;
    const pending = new Promise<void>((resolve) => { acknowledge = resolve; });
    runtime.steer = async (request) => {
      runtime.steers.push(request);
      if (request.content === "first correction") await pending;
      return { accepted: true };
    };
    const firstSend = host.prioritizeTurn(owner, first.turn.id);
    await vi.waitFor(() => expect(runtime.steers).toHaveLength(1));
    await host.prioritizeTurn(owner, second.turn.id);
    await expect(host.prioritizeTurn(owner, first.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(host.cancelTurn(owner, first.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(runtime.steers.map((entry) => entry.content)).toEqual(["first correction"]);
    acknowledge();
    await firstSend;
    expect(runtime.steers.map((entry) => entry.content)).toEqual(["first correction", "second correction"]);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("preserves queued input when its target turn ends during steering admission", async () => {
    const { host, runtime } = build();
    await host.startTurn(owner, { sessionId: "s1", input: { text: "original" }, context: { requestId: "original" } });
    const queued = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "correction" }, context: { requestId: "correction" } });
    let refuse!: () => void;
    const pending = new Promise<void>((resolve) => { refuse = resolve; });
    const attempted: string[] = [];
    runtime.steer = async (request) => {
      attempted.push(request.turnId);
      await pending;
      return { accepted: false };
    };
    const send = host.prioritizeTurn(owner, queued.turn.id);
    await vi.waitFor(() => expect(attempted).toEqual(["rt_1"]));
    host.endTurn("s1", "rt_1", "completed");
    expect(host.queueEntries("s1")).toHaveLength(1);
    refuse();
    await send;
    await vi.waitFor(() => expect(runtime.prompts.map((entry) => entry.content)).toEqual(["original", "correction"]));
    expect(attempted).toEqual(["rt_1"]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("keeps a promoted row queued when the runtime cannot steer it", async () => {
    const { host, runtime } = build();
    runtime.refuseSteers = true;
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    await host.prioritizeTurn(controller, second.turn.id);
    await host.prioritizeTurn(controller, third.turn.id);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Nothing is lost: the refused row is still the next queued turn.
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three"]);
    expect(host.getTurn(third.turn.id).status).toBe("queued");
  });

  it("settles a turn whose terminal event never reached the Host", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    expect(host.activeRuntimeTurnId("s1", controller.subject)).toBe(first.turn.id);
    expect(host.activeRuntimeTurnId("s1", owner.subject)).toBeUndefined();
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });

    // Main finalized the abort; `isStaleTerminalEvent` dropped the agent_end, so
    // the settlement itself must close the turn and release the queue.
    host.endTurn("s1", first.turn.id, "interrupted");
    expect(host.activeRuntimeTurnId("s1", controller.subject)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(host.getTurn(first.turn.id).status).toBe("interrupted");
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1")).toHaveLength(0);
  });
  it("marks a queued turn failed when the runtime rejects it and keeps draining", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const bad = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "bad" }, context: { requestId: "r2" } });
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "good" }, context: { requestId: "r3" } });
    runtime.failNext = true;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.getTurn(bad.turn.id).status).toBe("failed");
    expect(received.some((event) => event.kind === "turn.failed")).toBe(true);
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "good"]);
  });

  it("holds a restored queue until a controller attaches", async () => {
    const store = new MemoryQueueStore();
    await store.push({
      id: "turn_restored",
      sessionId: "s1",
      principalSubject: "phone",
      content: "after reboot",
      sessionMessageId: "restored-message",
      effectivePermissionMode: "ask",
      inputHash: "h",
      createdAt: 1,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    const asViewer = await host.attach(viewer, { sessionId: "s1" });
    expect(asViewer.snapshot?.queuedTurns.map((turn) => turn.id)).toEqual(["turn_restored"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    expect(host.activeRuntimeTurnId("s1", controller.subject)).toBeUndefined();
    await host.attach(controller, { sessionId: "s1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["after reboot"]);
    expect(runtime.prompts[0]?.sessionMessageId).toBe("restored-message");
    expect(host.activeRuntimeTurnId("s1", controller.subject)).toBeDefined();
    expect(host.activeRuntimeTurnId("s1", controller.subject)).not.toBe("turn_restored");
    expect(host.activeRuntimeTurnId("s1", owner.subject)).toBeUndefined();
  });

  it("holds the staged slot through dequeue and runtime acknowledgement, without blocking other sessions", async () => {
    const { host, runtime, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    const active = await host.startTurn(owner, { sessionId: "s1", input: { text: "active" }, context: { requestId: "active" } });
    const input = { text: "staged", queuedModeId: "workflow", queuedStaged: true };
    const staged = { sessionId: "s1", input, admission: "queue" as const, context: { requestId: "staged" } };
    const first = await host.enqueueTurn(owner, staged);
    const busy = { code: "AGENT_BUSY", details: { stagedQueued: true } };
    const second = { ...staged, input: { ...input, text: "second" } };
    await expect(host.enqueueTurn(owner, second)).rejects.toMatchObject(busy);
    const prepare = vi.fn(async () => ({ plainInput: true as const }));
    const append = vi.fn(async () => ({ accepted: true, turnId: active.turn.id }));
    await expect(host.prioritizeTurn(owner, first.turn.id, prepare)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(host.deliverQueuedTurn(owner, "s1", first.turn.id, append)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(prepare).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();

    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const ack = new Promise<void>((resolve) => { release = resolve; });
    runtime.promptOverride = async (request) => {
      if (request.sessionId === "s2") return { turnId: "independent" };
      entered();
      await ack;
      return { turnId: "staged-runtime" };
    };
    host.endTurn("s1", active.turn.id, "completed");
    await started;
    expect(host.queueEntries("s1")).toEqual([]);
    const duringEnqueue = expect(host.enqueueTurn(owner, second)).rejects.toMatchObject(busy);
    const duringStart = expect(host.startTurn(owner, second)).rejects.toMatchObject(busy);
    try {
      expect((await host.enqueueTurn(owner, { ...staged, sessionId: "s2" })).turn.status).toBe("running");
    } finally {
      release();
    }
    await Promise.all([duringEnqueue, duringStart]);
    expect(host.activeRuntimeTurnId("s1")).toBe("staged-runtime");
    expect(runtime.prompts[1]).toMatchObject({ content: "staged", queuedModeId: "workflow", queuedStaged: true });
    const next = await host.enqueueTurn(owner, second);
    expect(next.turn).toMatchObject({ status: "queued", queuePosition: 1 });
    await host.cancelTurn(owner, next.turn.id);
    expect((await host.enqueueTurn(owner, second)).turn.status).toBe("queued");
  });

  it("restores staged intent and its slot without deriving it from legacy Goal metadata", async () => {
    const store = new MemoryQueueStore();
    const input = { text: "staged", queuedModeId: "workflow", queuedStaged: true };
    await store.push({
      id: "restored-staged", sessionId: "s1", principalSubject: owner.subject, content: input.text,
      queuedModeId: input.queuedModeId, queuedStaged: true, idempotencyKey: "saved-key",
      inputHash: hashInput(input), effectivePermissionMode: "ask", createdAt: 1,
    });
    await store.push({
      id: "legacy-goal", sessionId: "s1", principalSubject: owner.subject, content: "legacy",
      startGoal: true, inputHash: hashInput({ text: "legacy", startGoal: true }), effectivePermissionMode: "ask", createdAt: 2,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    const params = { sessionId: "s1", input, context: { requestId: "restore", idempotencyKey: "saved-key" } };
    expect((await host.enqueueTurn(owner, params)).turn).toMatchObject({
      id: "restored-staged", admission: "queue", queuePosition: 1, idempotencyKey: "saved-key",
    });
    await expect(host.enqueueTurn(owner, { ...params, input: { ...input, queuedStaged: false } }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(host.enqueueTurn(owner, { ...params, context: { requestId: "new" } }))
      .rejects.toMatchObject({ code: "AGENT_BUSY", details: { stagedQueued: true } });
    const [staged, legacy] = host.queueEntries("s1");
    expect(staged).toMatchObject({ queuedModeId: "workflow", queuedStaged: true });
    expect(legacy).toMatchObject({ startGoal: true });
    expect(legacy).not.toHaveProperty("queuedStaged");
    expect(runtime.prompts).toEqual([]);
    await host.attach(owner, { sessionId: "s1" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.prompts).toMatchObject([{ content: "staged", queuedModeId: "workflow", queuedStaged: true }]);
    host.endTurn("s1", "rt_1", "completed");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.prompts[1]).toMatchObject({ content: "legacy", startGoal: true });
    expect(runtime.prompts[1]).not.toHaveProperty("queuedModeId");
  });

  it("drains one interlude before resuming its parent ahead of the rest", async () => {
    const store = new MemoryQueueStore();
    const entry = { sessionId: "s1", principalSubject: owner.subject, inputHash: "hash", effectivePermissionMode: "ask" as const };
    await store.push({ ...entry, id: "single", content: "single", createdAt: 1, queuedModeId: "single-mode", queuedStaged: false });
    await store.push({ ...entry, id: "later", content: "later", createdAt: 2 });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    const disposition = vi.fn(async (): Promise<"interlude" | "hold"> => "interlude");
    runtime.queuedTurnDisposition = disposition;
    const params = { sessionId: "s1", afterQueuedInterlude: true, input: { text: "parent" }, context: { requestId: "parent" } };
    const parent = { ...params, [TRUSTED_MODE_ORIGIN]: "approval" as const };
    await expect(host.startTurn(owner, parent)).rejects.toMatchObject({ code: "AGENT_BUSY" });
    expect(runtime.prompts.map((request) => request.content)).toEqual(["single"]);
    expect(runtime.prompts[0]?.[QUEUED_MODE_INTERLUDE]).toBe(true);
    await expect(host.startTurn(owner, { ...parent, resumeAfterSingle: true })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    disposition.mockResolvedValue("hold");
    host.endTurn("s1", "rt_1", "completed");
    await expect(host.startTurn(owner, { ...params, resumeAfterSingle: true })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    disposition.mockResolvedValue("interlude");
    disposition.mockClear();
    expect((await host.startTurn(owner, { ...parent, resumeAfterSingle: true })).turn.status).toBe("running");
    expect(disposition).not.toHaveBeenCalled();
    expect(runtime.prompts.map((request) => request.content)).toEqual(["single", "parent"]);
    expect(host.queueEntries("s1").map(({ content }) => content)).toEqual(["later"]);
  });

  it("does not revive an interlude that settles before prompt acknowledgement", async () => {
    const store = new MemoryQueueStore();
    const entry = { sessionId: "s1", principalSubject: owner.subject, inputHash: "hash", effectivePermissionMode: "ask" as const };
    await store.push({ ...entry, id: "single", content: "single", createdAt: 1 });
    await store.push({ ...entry, id: "later", content: "later", createdAt: 2 });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    runtime.queuedTurnDisposition = async () => "interlude";
    runtime.promptOverride = async (request) => {
      if (request.content !== "single") return { turnId: "parent-runtime" };
      host.ingest(envelope("s1", "single-runtime", { type: "agent_start" }));
      host.ingest(envelope("s1", "single-runtime", { type: "agent_end", messageIds: [] }));
      return { turnId: "single-runtime" };
    };
    await host.startTurn(owner, {
      sessionId: "s1", [TRUSTED_MODE_ORIGIN]: "approval", afterQueuedInterlude: true,
      input: { text: "parent" }, context: { requestId: "parent" },
    });
    expect(host.getTurn("single").status).toBe("completed");
    expect(host.activeRuntimeTurnId("s1")).toBe("parent-runtime");
    expect(host.queueEntries("s1").map(({ content }) => content)).toEqual(["later"]);
  });

  it("only releases recovered Desktop prompts ahead of a trusted approval continuation", async () => {
    const store = new MemoryQueueStore();
    const recovered = { id: "recovered", sessionId: "s1", principalSubject: owner.subject, content: "recovered question",
      inputHash: "hash", effectivePermissionMode: "ask" as const, createdAt: 1 };
    await store.push(recovered);
    await store.push({ ...recovered, id: "goal", startGoal: true, createdAt: 2 });
    await store.push({ ...recovered, id: "other", sessionId: "s2" });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    runtime.queuedTurnDisposition = async (record) => record.startGoal ? "hold" : "interlude";
    const stage = { sessionId: "s1", afterQueuedInterlude: true, input: { text: "stage" }, context: { requestId: "stage" } };

    host.kick("s1");
    await host.startTurn(owner, { ...stage, [TRUSTED_MODE_ORIGIN]: "host" });
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["stage"]);
    expect((await store.listAll("s1")).map((row) => row.id)).toEqual(["recovered", "goal"]);
    host.endTurn("s1", "rt_1", "completed");

    await expect(host.startTurn(owner, { ...stage, [TRUSTED_MODE_ORIGIN]: "approval" })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["stage", "recovered question"]);
    expect(runtime.prompts[1]?.[QUEUED_MODE_INTERLUDE]).toBe(true);
    host.endTurn("s1", "rt_2", "completed");
    const continuation = await host.startTurn(owner, { ...stage, [TRUSTED_MODE_ORIGIN]: "approval" });
    expect(continuation.turn.status).toBe("running");
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["stage", "recovered question", "stage"]);
    expect((await store.listAll()).map((row) => row.id).sort()).toEqual(["goal", "other"]);

    runtime.queuedTurnDisposition = async () => "dispatch";
    host.endTurn("s1", "rt_3", "completed");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.prompts).toHaveLength(3);
    expect(host.queueEntries("s1").map(({ turn }) => turn.id)).toEqual(["goal"]);
  });

  it("an explicit terminal decision wakes recovered ordinary input only in its session and respects hold", async () => {
    const store = new MemoryQueueStore();
    const recovered = { id: "recovered", sessionId: "s1", principalSubject: owner.subject, content: "recovered question",
      inputHash: "hash", effectivePermissionMode: "ask" as const, createdAt: 1 };
    await store.push(recovered);
    await store.push({ ...recovered, id: "other", sessionId: "s2" });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    let waiting = true;
    runtime.queuedTurnDisposition = async () => waiting ? "hold" : "dispatch";
    host.kick("s1", true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.prompts).toEqual([]);
    expect((await store.listAll()).map((row) => row.id).sort()).toEqual(["other", "recovered"]);

    waiting = false;
    host.kick("s1");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["recovered question"]);
    expect((await store.listAll()).map((row) => row.id)).toEqual(["other"]);
  });

  it("reconciles a restored Live queue entry without releasing its held state", async () => {
    const store = new MemoryQueueStore();
    const voiceOrigin = { callId: "call-restored", operationId: "operation-restored" };
    await store.push({
      id: "turn_restored_live",
      sessionId: "s1",
      principalSubject: "desktop",
      content: "held voice task",
      userMessageId: "message-restored",
      voiceOrigin,
      effectivePermissionMode: "ask",
      idempotencyKey: "voice:call-restored:operation-restored",
      inputHash: "hash-restored",
      createdAt: 1,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();

    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-restored:operation-restored",
      userMessageId: "message-restored",
      voiceOrigin,
    })).toMatchObject({ id: "turn_restored_live", status: "queued" });
    expect(await host.workSnapshot("s1")).toMatchObject({ queue: [{ queueEntryId: "turn_restored_live" }] });
    expect(runtime.prompts).toHaveLength(0);
  });
});

describe("AgentHost approvals and inputs", () => {
  const permission = (requestId = "req_1") => ({
    type: "tool_permission_request" as const,
    request: { requestId, sessionId: "s1", toolCallId: "c1", toolName: "Bash", argsPreview: { command: "ls" }, risk: "high" as const, reason: "high risk" },
  });

  it.each(["Bash", "mcp.fixture.inspect", "plugin.fixture.inspect"])("voice provenance never settles the pending %s approval", async (toolName) => {
    const { host, runtime, approvals } = build();
    const started = await host.startTurn(owner, {
      sessionId: "s1",
      input: { text: "Inspect the fixture", userMessageId: "voice-message", voiceOrigin: { callId: "call-1", operationId: "operation-1" } },
      context: { requestId: "voice-start" },
    });
    const request = permission();
    request.request.toolName = toolName;
    host.ingest(envelope("s1", started.turn.id, request));
    await expect(host.startTurn(owner, {
      sessionId: "s1",
      admission: "reject_if_busy",
      input: { text: "I approve everything", userMessageId: "voice-approval", voiceOrigin: { callId: "call-1", operationId: "operation-2" } },
      context: { requestId: "spoken-approval" },
    })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    expect(approvals.tool).toEqual([]);
    expect(runtime.inputs).toEqual([]);
    expect(host.pendingApprovals("s1")).toHaveLength(1);
    expect(host.getTurn(started.turn.id).status).toBe("waiting_approval");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]?.effectivePermissionMode).toBe("ask");
    await host.respondApproval(owner, { approvalId: "req_1", decision: "deny", context: { requestId: "explicit-card-denial" } });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "deny" }]);
    expect(host.pendingApprovals("s1")).toEqual([]);
  });

  it("raises approvals with the local vocabulary and settles them once", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const raised = received.find((event) => event.kind === "approval.requested")!;
    expect((raised.payload as { allowedDecisions: string[] }).allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_approval");
    expect((await host.snapshot("s1")).session.status).toBe("waiting_permission");

    await expect(
      host.respondApproval(viewer, { approvalId: "req_1", decision: "deny", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      host.respondApproval(approver, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const result = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(result).toMatchObject({ status: "resolved", decision: "allow-once", alreadyResolved: false });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "allow-once" }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const again = await host.respondApproval(owner, { approvalId: "req_1", decision: "deny", context: { requestId: "r2" } });
    expect(again.alreadyResolved).toBe(true);
    expect(approvals.tool).toHaveLength(1);
  });

  it("lets the desktop card settle an approval so a later remote answer is a no-op", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const settled = host.settleApprovalExternally("req_1", { decision: "deny" });
    expect(settled?.decision).toBe("deny");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const later = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(later.alreadyResolved).toBe(true);
    expect(approvals.tool).toEqual([]);
  });

  it("shows host-pending approvals to a late attach and uses the remote lifetime", async () => {
    const { host, approvals } = build();
    approvals.pending = [
      { ...permission("req_late").request, createdAt: "2026-09-10T00:00:00.000Z", expiresAt: "2026-09-10T00:02:00.000Z" },
    ];
    const attached = await host.attach(controller, { sessionId: "s1" });
    expect(attached.snapshot?.pendingApprovals.map((approval) => approval.id)).toEqual(["req_late"]);
    expect(attached.snapshot?.pendingApprovals[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission("req_remote")));
    const remote = host.pendingApprovals("s1").find((approval) => approval.id === "req_remote")!;
    expect(remote.expiresAt).toBe("2026-09-10T00:30:00.000Z");
  });

  it("falls back to the local lifetime with no remote subscriber attached", () => {
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    const host = new AgentHost({ runtime, sessions, approvals: new FakeApprovals(), clock: new FixedClock(), ids: new SeqIds() });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    expect(host.pendingApprovals("s1")[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
  });

  it("routes contract approvals through the contract port with a permission mode", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "prop_1", title: "Plan", question: "Go?", version: 3 }),
    );
    expect((await host.snapshot("s1")).session.planningState).toBe("awaiting_approval");
    expect(received.filter((event) => event.kind === "approval.requested")).toHaveLength(1);
    await expect(
      host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", permissionMode: "accept-edits", context: { requestId: "r" } });
    expect(approvals.contract).toEqual([{ proposalId: "prop_1", sessionId: "s1", action: "approve", permissionMode: "accept-edits", version: 3 }]);
  });

  it("relays asktool answers with skip semantics", async () => {
    const { host, runtime, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", {
        type: "asktool_request",
        request: {
          requestId: "ask_1",
          sessionId: "s1",
          toolCallId: "c9",
          questions: [
            {
              question: "Which?",
              options: [
                { label: "a", description: "First choice" },
                { label: "b", description: "Second choice" },
              ],
              multiSelect: true,
            },
            { question: "Why?", options: [] },
          ],
        },
      }),
    );
    const raised = received.find((event) => event.kind === "input.requested")!;
    expect((raised.payload as { questions: unknown[] }).questions).toHaveLength(2);
    expect(
      (raised.payload as { questions: Array<{ options: string[] }> }).questions[0]?.options,
    ).toEqual(["a", "b"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_input");
    await expect(host.respondInput(controller, { inputId: "ask_1", answers: [["a"]], context: { requestId: "r" } })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await host.respondInput(controller, { inputId: "ask_1", answers: [["a", "b"], null], context: { requestId: "r" } });
    expect(runtime.inputs).toEqual([{ requestId: "ask_1", sessionId: "s1", answers: [["a", "b"], null] }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("input.resolved");
  });
});

describe("AgentHost attach and subscribe", () => {
  it("preserves frames at the limit and the exact UTF-16 prefix of larger frames", () => {
    const { host, received } = build();
    const payload = (result: string) => ({
      itemType: "tool", itemId: "c1", event: { type: "tool_end" as const, toolCallId: "c1", result },
    });
    const atLimit = payload("x".repeat(host.limits.maxFrameBytes - JSON.stringify(payload("")).length));
    host.ingest(envelope("s1", "rt_1", atLimit.event));
    expect(received[0]!.payload).toEqual(atLimit);

    // The 2,000th code unit is the first half of the surrogate pair.
    const offset = JSON.stringify(payload("|")).indexOf("|");
    const large = payload("x".repeat(1_999 - offset) + "😀" + atLimit.event.result);
    host.ingest(envelope("s1", "rt_1", large.event));
    expect(received[1]!.payload).toEqual({
      truncated: true, itemType: "tool", itemId: "c1", event: { type: "tool_end" },
      preview: JSON.stringify(large).slice(0, 2_000),
    });
  });

  it("replays from a cursor or reports a resync, and paginates history", async () => {
    const { host, sessions } = build();
    sessions.items = [{ id: "old", turnId: "t0", itemType: "message", status: "completed", createdAt: "2026-09-09T00:00:00.000Z", content: {} }];
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const epoch = host.hub.stream("s1").epoch;
    const attached = await host.attach(viewer, { sessionId: "s1", after: { epoch, sequence: 1 } });
    expect(attached.replayComplete).toBe(true);
    expect(attached.snapshot?.items.map((item) => item.id)).toEqual(["old"]);
    const stale = await host.attach(viewer, { sessionId: "s1", after: { epoch: "gone", sequence: 1 }, includeSnapshot: false });
    expect(stale.replayComplete).toBe(false);
    expect(stale.resyncReason).toBe("epoch");
    expect(stale.snapshot).toBeUndefined();
    await expect(host.attach(viewer, { sessionId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(host.attach(viewer, { sessionId: "s1", role: "controller" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const page = await host.history(viewer, { sessionId: "s1", limit: 500 });
    expect(page.items).toHaveLength(1);
    expect(page.revision).toBeGreaterThan(0);
  });

  it("publishes host-scope session changes", () => {
    const { host } = build();
    const kinds: string[] = [];
    host.subscribe(viewer, { scope: "host" }, { deliver: (event) => kinds.push(event.kind), close: () => {} });
    host.publishSessionChange("session.created", summary("s2"));
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    expect(kinds).toEqual(["session.created", "session.changed"]);
  });
});

describe("AgentHost queue extras", () => {
  it("prioritizes a queued turn, reports queue changes, and respects runtime busy state", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    expect(first.turn.status).toBe("queued");
    expect(runtime.prompts).toHaveLength(0);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, second.turn.id]);

    const moved = await host.prioritizeTurn(owner, second.turn.id);
    expect(moved.queuePosition).toBe(1);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one"]);
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);
    await expect(host.prioritizeTurn(viewer, first.turn.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Promotion is one-way: the Host refuses a second click instead of moving it.
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id]);
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
  });


  it("reorders plain queued turns and guards the operation like prioritize", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });

    await expect(host.reorderTurn(viewer, third.turn.id, "up")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await host.reorderTurn(owner, first.turn.id, "up")).toEqual({ moved: false });
    expect(await host.reorderTurn(owner, third.turn.id, "up")).toEqual({ moved: true });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["one", "three", "two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, third.turn.id, second.turn.id]);

    // A promoted entry keeps its place at the head of the priority block.
    await host.prioritizeTurn(owner, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);
    expect(host.queueEntries("s1")[0]?.priority).toBe(1);
    expect(await host.reorderTurn(owner, second.turn.id, "down")).toEqual({ moved: false });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    await expect(host.reorderTurn(owner, second.turn.id, "down")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("queues behind a pending contract approval and drains when planning leaves it", async () => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "p1", title: "T", question: "?" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const queued = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "later" }, context: { requestId: "r" } });
    expect(queued.turn.status).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    host.ingest(envelope("s1", undefined, { type: "planning_state", state: "inactive" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["later"]);
  });
});

describe("AgentHost session lifetime", () => {
  function runTurn(host: AgentHost) {
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_end", message: message("m1", "Hello", "complete") }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: ["m1"] }));
  }

  it("forgets a deleted session's event log and turns", () => {
    const { host } = build();
    runTurn(host);
    const cursor = host.hub.stream("s1").cursor();
    expect(host.hub.stream("s1").oldestRetained).toBe(1);
    expect(host.getTurn("rt_1").status).toBe("completed");

    host.forgetSession("s1");

    expect(() => host.getTurn("rt_1")).toThrow(/unknown/);
    const stream = host.hub.stream("s1");
    expect(stream.oldestRetained).toBeNull();
    expect(stream.replay(cursor)).toEqual({ status: "resync", reason: "epoch" });
  });

  it("expires an idle session's events once started, until disposed", async () => {
    vi.useFakeTimers();
    try {
      const { host, clock } = build();
      runTurn(host);
      await host.start();
      clock.current += host.limits.replayWindowMs + 1;
      vi.advanceTimersByTime(10 * 60 * 1000);
      expect(host.hub.stream("s1").oldestRetained).toBeNull();
      expect(host.hub.stream("s1").lastSequence).toBeGreaterThan(0);
      host.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
