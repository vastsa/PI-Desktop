import { createServer, type ServerResponse } from "node:http";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { SubagentDefinition, SubagentLiveSummary } from "@pi-desktop/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdleRuntimes, type ReleasableRuntime } from "./idle-runtimes.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { DesktopAgentRuntime, type DelegationRecord } from "./runtime.js";
import {
  SubagentScheduler,
  type ScheduledDelegation,
} from "./subagent-scheduler.js";
import { dispatchSubagentSchedulerRpc } from "./sidecar-subagent-rpc.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeDelegation(
  overrides: Partial<ScheduledDelegation> = {},
): {
  record: ScheduledDelegation;
  resolveCompletion: () => void;
  abortSpy: ReturnType<typeof vi.fn>;
} {
  const gate = deferred();
  const abortSpy = vi.fn();
  const record: ScheduledDelegation = {
    delegationId: "del-1",
    agentName: "explorer",
    modelId: "gpt-test",
    thinkingLevel: "off",
    status: "running",
    startedAt: 1_000,
    completion: gate.promise,
    abort: abortSpy,
    stopRequested: false,
    turns: 1,
    toolCalls: 2,
    reportDelivered: false,
    ...overrides,
  };
  return { record, resolveCompletion: gate.resolve, abortSpy };
}

function replySse(res: ServerResponse, model: string, text: string) {
  const base = { id: "fixture", object: "chat.completion.chunk", created: 1, model };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

async function startModelServer(
  handle: (req: { model: string }, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    await handle(JSON.parse(raw) as { model: string }, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  const provider = (modelId: string): RuntimeProviderConfig => ({
    id: "fixture",
    name: "Fixture",
    modelId,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "fixture",
    authKind: "api_key_and_base_url",
    apiStyle: "openai-chat",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
  });
  return { provider };
}

function findTool(runtime: DesktopAgentRuntime, name: string): AgentTool {
  const state = (runtime as unknown as { agent: { state: { tools: AgentTool[] } } }).agent.state;
  const found = state.tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing tool ${name}`);
  return found;
}

describe("SubagentScheduler", () => {
  it("emits native lifecycle exactly once, never for leases, replay, or ACK", async () => {
    vi.useFakeTimers();
    const onLifecycle = vi.fn();
    const scheduler = new SubagentScheduler({ onLifecycle }, { deliveryLeaseMs: 50 });
    const { record } = makeDelegation();
    scheduler.sessionDelegations("s").set(record.delegationId, record);
    scheduler.recordStarted("s", record);
    scheduler.recordStarted("s", record);
    record.status = "failed";
    record.result = { status: "failed", report: "", error: { code: "PROVIDER_RATE_LIMITED", message: "private data" } };
    scheduler.recordSettled("s", record);
    scheduler.recordSettled("s", record);
    const [first] = scheduler.claimDeliveries("s");
    expect(first).toMatchObject({ reportKind: "diagnostic", error: { code: "PROVIDER_RATE_LIMITED" } });
    expect(onLifecycle.mock.calls.map(([event]) => event)).toMatchObject([
      { phase: "started", sessionId: "s", summary: { status: "running" } },
      { phase: "settled", sessionId: "s", summary: { status: "failed", errorCode: first.error?.code }, delivery: first },
    ]);
    expect(JSON.stringify(onLifecycle.mock.calls)).not.toContain("private data");
    const requeue = (item: unknown) => dispatchSubagentSchedulerRpc("agent.requeueSubagentDeliveries", { sessionId: "s", deliveries: [item] }, scheduler);
    await requeue({ ...first, reportKind: "invalid" });
    await requeue({ ...first, error: { ...first.error, charactersProduced: -1 } });
    expect(scheduler.claimDeliveries("s")).toEqual([]);
    await requeue({ ...first, report: "must not replace the original" });
    expect(scheduler.claimDeliveries("s")).toEqual([first]);
    vi.advanceTimersByTime(50);
    expect(scheduler.claimDeliveries("s")).toEqual([first]);
    scheduler.ackDeliveries("s", [record.delegationId]);
    scheduler.requeueDeliveries("s", [first]);
    scheduler.recordSettled("s", record);
    expect(scheduler.claimDeliveries("s")).toEqual([]);
    expect(onLifecycle).toHaveBeenCalledTimes(2);
  });

  it("shares per-session delegations across DesktopAgentRuntime dispose({ keepSubagents: true }) and rebuild", async () => {
    const childStarted = deferred();
    const childRelease = deferred();
    const deliveriesReady: string[] = [];

    const { provider } = await startModelServer(async (req, res) => {
      childStarted.resolve();
      await childRelease.promise;
      replySse(res, req.model, "Subagent survived rebuild.");
    });

    const scheduler = new SubagentScheduler<DelegationRecord>({
      onDeliveriesReady: (sessionId) => deliveriesReady.push(sessionId),
    });
    const worker: SubagentDefinition = {
      name: "researcher",
      source: "builtin",
      description: "Research.",
      prompt: "Research.",
      tools: ["Read"],
      permission: "ask",
    };

    const makeRuntime = (modelId: string) =>
      new DesktopAgentRuntime({
        sessionId: "sess-rebuild",
        mode: "agent",
        provider: provider(modelId),
        subagents: [worker],
        subagentScheduler: scheduler,
        thinkingLevel: "off",
        commandShell: {
          id: "bash",
          label: "Bash",
          dialect: "posix",
          available: true,
          isDefault: true,
        },
        host: { call: async () => undefined as never },
        onEvent: () => {},
      });

    const firstRuntime = makeRuntime("model-v1");
    const taskRes = await findTool(firstRuntime, "Task").execute("tc-1", {
      agent: "researcher",
      task: "Analyze codebase.",
    });
    const delegationId = (taskRes.details as { delegationId: string }).delegationId;
    await childStarted.promise;

    // Tear down first runtime as sidecar does on config mismatch, keeping subagents alive.
    await firstRuntime.dispose({ keepSubagents: true });
    expect(scheduler.activeCount("sess-rebuild")).toBe(1);
    expect(scheduler.hasActiveOrPending("sess-rebuild")).toBe(true);

    // Construct rebuilt runtime attached to the same scheduler.
    const rebuiltRuntime = makeRuntime("model-v2");
    cleanups.push(() => rebuiltRuntime.dispose());

    const listWhileRunning = await findTool(rebuiltRuntime, "TaskList").execute("tc-list", {});
    expect(listWhileRunning.details).toMatchObject({
      delegations: [expect.objectContaining({ delegationId, status: "running" })],
    });

    // Let child finish; delivery should settle into the shared scheduler.
    childRelease.resolve();
    const record = scheduler.sessionDelegations("sess-rebuild").get(delegationId)!;
    await record.completion;

    expect(scheduler.activeCount("sess-rebuild")).toBe(0);
    expect(scheduler.hasActiveOrPending("sess-rebuild")).toBe(true);
    expect(deliveriesReady).toContain("sess-rebuild");

    const claimed = scheduler.claimDeliveries("sess-rebuild");
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      delegationId,
      agentName: "researcher",
      status: "completed",
      report: "Subagent survived rebuild.",
    });
    expect(scheduler.hasActiveOrPending("sess-rebuild")).toBe(true);
    expect(scheduler.ackDeliveries("sess-rebuild", [claimed[0].delegationId])).toEqual([delegationId]);
    expect(scheduler.hasActiveOrPending("sess-rebuild")).toBe(false);
  });

  it("tracks hasActiveOrPending across running, pending delivery, and claimed states and pins IdleRuntimes", async () => {
    const scheduler = new SubagentScheduler();
    const runtimes = new Map<string, ReleasableRuntime>();
    const disposeSpy = vi.fn<(options: { keepProviderState: true }) => Promise<void>>(async () => {});
    const fakeRuntime: ReleasableRuntime = {
      getStatus: () => ({ isRunning: false }),
      dispose: disposeSpy,
    };
    runtimes.set("sess-pin", fakeRuntime);

    let now = 1000;
    const idleRuntimes = new IdleRuntimes(runtimes, {
      isPinned: (sid) => scheduler.hasActiveOrPending(sid),
      now: () => now,
    });

    expect(scheduler.hasActiveOrPending("sess-pin")).toBe(false);

    const { record } = makeDelegation({ delegationId: "del-pin", startedAt: 1000 });
    scheduler.sessionDelegations("sess-pin").set(record.delegationId, record);

    // Pinned while running.
    expect(scheduler.hasActiveOrPending("sess-pin")).toBe(true);
    now += 60_000;
    expect(await idleRuntimes.release(1000)).toEqual([]);
    expect(runtimes.has("sess-pin")).toBe(true);

    // Settle -> still pinned while pending delivery remains unclaimed.
    record.status = "completed";
    record.completedAt = 2000;
    record.result = { status: "completed", report: "Done." };
    scheduler.recordSettled("sess-pin", record);

    expect(scheduler.activeCount("sess-pin")).toBe(0);
    expect(scheduler.hasActiveOrPending("sess-pin")).toBe(true);
    now += 60_000;
    expect(await idleRuntimes.release(1000)).toEqual([]);
    expect(runtimes.has("sess-pin")).toBe(true);

    // Claimed delivery stays pinned until acknowledged.
    expect(scheduler.claimDeliveries("sess-pin")).toHaveLength(1);
    expect(scheduler.hasActiveOrPending("sess-pin")).toBe(true);
    expect(scheduler.outstandingDeliveryCount("sess-pin")).toBe(1);
    now += 60_000;
    expect(await idleRuntimes.release(1000)).toEqual([]);
    expect(runtimes.has("sess-pin")).toBe(true);

    // Acknowledged claim -> unpinned, idle sweep can now release runtime.
    expect(scheduler.ackDeliveries("sess-pin", ["del-pin"])).toEqual(["del-pin"]);
    expect(scheduler.hasActiveOrPending("sess-pin")).toBe(false);
    expect(scheduler.outstandingDeliveryCount("sess-pin")).toBe(0);
    now += 60_000;
    expect(await idleRuntimes.release(1000)).toEqual(["sess-pin"]);
    expect(disposeSpy).toHaveBeenCalledWith({ keepProviderState: true });
  });

  it("queues completed, failed, timed_out, and single-item user stopped deliveries and fires hooks", () => {
    const statusEvents: Array<{ sessionId: string; summaries: SubagentLiveSummary[] }> = [];
    const readySessions: string[] = [];
    const scheduler = new SubagentScheduler({
      onStatusChanged: (sessionId, summaries) => statusEvents.push({ sessionId, summaries }),
      onDeliveriesReady: (sessionId) => readySessions.push(sessionId),
    });

    const cases = [
      {
        delegationId: "d-ok",
        agentName: "reviewer",
        status: "completed" as const,
        startedAt: 100,
        completedAt: 600,
        parentToolCallId: "ptc-1",
        taskTurnId: "turn-1",
        result: { status: "completed" as const, report: "All checks passed." },
      },
      {
        delegationId: "d-fail",
        agentName: "fixer",
        status: "failed" as const,
        startedAt: 200,
        completedAt: 500,
        result: {
          status: "failed" as const,
          report: "",
          error: { code: "PROVIDER_ERROR", message: "Upstream 502" },
        },
      },
      {
        delegationId: "d-timeout",
        agentName: "scanner",
        status: "timed_out" as const,
        startedAt: 300,
        completedAt: 900,
        result: { status: "timed_out" as const, report: "Partial scan results" },
      },
      {
        delegationId: "d-stopped-empty",
        agentName: "builder",
        status: "stopped" as const,
        startedAt: 400,
        completedAt: 450,
      },
      {
        delegationId: "d-stopped-partial",
        agentName: "tester",
        status: "stopped" as const,
        startedAt: 500,
        completedAt: 550,
        result: { status: "aborted" as const, report: "Ran 3 of 5 suites" },
      },
    ];

    for (const c of cases) {
      const { record } = makeDelegation(c);
      scheduler.sessionDelegations("sess-1").set(record.delegationId, record);
      scheduler.recordSettled("sess-1", record);
    }

    expect(readySessions).toHaveLength(5);
    expect(statusEvents).toHaveLength(5);

    const deliveries = scheduler.claimDeliveries("sess-1");
    expect(deliveries).toHaveLength(5);
    expect(deliveries[0]).toMatchObject({
      delegationId: "d-ok",
      status: "completed",
      report: "All checks passed.",
      durationMs: 500,
      parentToolCallId: "ptc-1",
      originTurnId: "turn-1",
    });
    expect(deliveries[1]).toMatchObject({
      delegationId: "d-fail",
      status: "failed",
      report: "No usable report was received.", reportKind: "diagnostic",
      error: { code: "PROVIDER_ERROR", message: "The model service could not complete the request." },
    });
    expect(deliveries[2]).toMatchObject({
      delegationId: "d-timeout",
      status: "timed_out",
      report: "Partial scan results",
      reportKind: "partial", error: { code: "SUBAGENT_TIMEOUT", message: expect.any(String) },
      durationMs: 600,
    });
    expect(deliveries[3]).toMatchObject({
      delegationId: "d-stopped-empty",
      status: "stopped",
      report: expect.stringContaining("stopped"), reportKind: "diagnostic",
    });
    expect(deliveries[4]).toMatchObject({
      delegationId: "d-stopped-partial",
      status: "stopped",
      report: "Ran 3 of 5 suites", reportKind: "partial",
    });
  });

  it("distinguishes single-item stop (delivers stopped) from suppressDelivery stop (silences and clears pending)", async () => {
    const readySessions: string[] = [];
    const status = vi.fn();
    const scheduler = new SubagentScheduler({
      onStatusChanged: status,
      onDeliveriesReady: (sessionId) => readySessions.push(sessionId),
    });

    // Single-item stop with suppressDelivery: false (default).
    const first = makeDelegation({ delegationId: "d-single", agentName: "worker-a" });
    first.abortSpy.mockImplementation(() => {
      first.record.status = "stopped";
      first.record.completedAt = 1500;
      scheduler.recordSettled("sess-1", first.record);
      first.resolveCompletion();
    });
    scheduler.sessionDelegations("sess-1").set("d-single", first.record);

    const singleRes = await scheduler.stop("sess-1", ["d-single"], { suppressDelivery: false });
    expect(singleRes).toEqual({ stopped: ["d-single"], stopPending: [], notFound: [] });
    expect(first.record.stopRequested).toBe(true);
    expect(readySessions).toEqual(["sess-1"]);
    const singleDeliveries = scheduler.claimDeliveries("sess-1");
    expect(singleDeliveries).toHaveLength(1);
    expect(singleDeliveries[0]).toMatchObject({
      delegationId: "d-single",
      status: "stopped",
    });

    // Queue an already-settled pending delivery, then stop a running item with suppressDelivery: true.
    const alreadySettled = makeDelegation({
      delegationId: "d-queued",
      status: "completed",
      completedAt: 2000,
      result: { status: "completed", report: "Previously ready" },
    });
    scheduler.sessionDelegations("sess-1").set("d-queued", alreadySettled.record);
    scheduler.recordSettled("sess-1", alreadySettled.record);
    expect(scheduler.listPendingDeliveries("sess-1")).toEqual([
      { sessionId: "sess-1", ids: ["d-queued"] },
    ]);

    const second = makeDelegation({ delegationId: "d-suppressed", agentName: "worker-b" });
    second.abortSpy.mockImplementation(() => {
      expect(status.mock.lastCall?.[1]).toContainEqual(expect.objectContaining({
        delegationId: "d-suppressed", status: "running", stopRequested: true,
      }));
      second.record.status = "stopped";
      second.record.completedAt = 2500;
      scheduler.recordSettled("sess-1", second.record);
      second.resolveCompletion();
    });
    scheduler.sessionDelegations("sess-1").set("d-suppressed", second.record);

    readySessions.length = 0;
    const suppressedRes = await scheduler.stop("sess-1", ["d-suppressed"], {
      suppressDelivery: true,
    });
    expect(suppressedRes).toEqual({ stopped: ["d-suppressed"], stopPending: [], notFound: [] });
    expect(readySessions).toEqual([]);
    // Targeted stop with suppressDelivery suppresses only the targeted delegation,
    // preserving unrelated queued deliveries until a session-wide Stop All.
    expect(scheduler.listPendingDeliveries("sess-1")).toEqual([
      { sessionId: "sess-1", ids: ["d-queued"] },
    ]);
    await scheduler.stop("sess-1", undefined, { suppressDelivery: true });
    expect(scheduler.listPendingDeliveries("sess-1")).toEqual([]);
    expect(scheduler.claimDeliveries("sess-1")).toEqual([]);
  });

  it("stop(sessionId, undefined, { suppressDelivery: true }) stops only that session without affecting others", async () => {
    const scheduler = new SubagentScheduler();

    const s1a = makeDelegation({ delegationId: "s1-a" });
    s1a.abortSpy.mockImplementation(() => {
      s1a.record.status = "stopped";
      scheduler.recordSettled("sess-a", s1a.record);
      s1a.resolveCompletion();
    });
    const s1b = makeDelegation({ delegationId: "s1-b" });
    s1b.abortSpy.mockImplementation(() => {
      s1b.record.status = "stopped";
      scheduler.recordSettled("sess-a", s1b.record);
      s1b.resolveCompletion();
    });
    const s2 = makeDelegation({ delegationId: "s2-a" });

    scheduler.sessionDelegations("sess-a").set("s1-a", s1a.record);
    scheduler.sessionDelegations("sess-a").set("s1-b", s1b.record);
    scheduler.sessionDelegations("sess-b").set("s2-a", s2.record);

    const res = await scheduler.stop("sess-a", undefined, { suppressDelivery: true });
    expect(res.stopped.sort()).toEqual(["s1-a", "s1-b"]);
    expect(scheduler.activeCount("sess-a")).toBe(0);
    expect(scheduler.hasActiveOrPending("sess-a")).toBe(false);

    // Session B is untouched.
    expect(s2.abortSpy).not.toHaveBeenCalled();
    expect(scheduler.activeCount("sess-b")).toBe(1);
    expect(scheduler.hasActiveOrPending("sess-b")).toBe(true);
  });

  it("reports notFound for missing ids and stopPending when a running delegation does not settle in time", async () => {
    vi.useFakeTimers();
    const onStatusChanged = vi.fn();
    const scheduler = new SubagentScheduler({ onStatusChanged });
    const stuck = makeDelegation({ delegationId: "d-stuck" });
    // abort does NOT resolve completion or flip status
    scheduler.sessionDelegations("sess-1").set("d-stuck", stuck.record);

    const stopPromise = scheduler.stop("sess-1", ["d-stuck", "d-missing"]);
    expect(onStatusChanged).toHaveBeenCalledWith("sess-1", [
      expect.objectContaining({ delegationId: "d-stuck", stopRequested: true }),
    ]);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await stopPromise;

    expect(result).toEqual({
      stopped: [],
      stopPending: [{ delegationId: "d-stuck", status: "running" }],
      notFound: ["d-missing"],
    });
    expect(stuck.abortSpy).toHaveBeenCalledTimes(1);
  });

  it("claimDeliveries is one-shot atomic and requeueDeliveries preserves order and resets reportDelivered", () => {
    const readySessions: string[] = [];
    const scheduler = new SubagentScheduler({
      onDeliveriesReady: (sessionId) => readySessions.push(sessionId),
    });

    const d1 = makeDelegation({
      delegationId: "d-1",
      status: "completed",
      startedAt: 100,
      completedAt: 200,
      result: { status: "completed", report: "First" },
    });
    const d2 = makeDelegation({
      delegationId: "d-2",
      status: "completed",
      startedAt: 150,
      completedAt: 250,
      result: { status: "completed", report: "Second" },
    });
    scheduler.sessionDelegations("sess-1").set("d-1", d1.record);
    scheduler.sessionDelegations("sess-1").set("d-2", d2.record);
    scheduler.recordSettled("sess-1", d1.record);
    scheduler.recordSettled("sess-1", d2.record);

    // One-shot atomic claim.
    const claimed = scheduler.claimDeliveries("sess-1");
    expect(claimed.map((c) => c.delegationId)).toEqual(["d-1", "d-2"]);
    expect(d1.record.reportDelivered).toBe(true);
    expect(d2.record.reportDelivered).toBe(true);
    expect(scheduler.claimDeliveries("sess-1")).toEqual([]);
    expect(scheduler.hasActiveOrPending("sess-1")).toBe(true);

    // Requeue on AGENT_BUSY preserves order and notifies listeners.
    readySessions.length = 0;
    scheduler.requeueDeliveries("sess-1", claimed);
    expect(readySessions).toEqual(["sess-1"]);
    expect(d1.record.reportDelivered).toBe(false);
    expect(d2.record.reportDelivered).toBe(false);
    expect(scheduler.listPendingDeliveries("sess-1")).toEqual([
      { sessionId: "sess-1", ids: ["d-1", "d-2"] },
    ]);

    // Partial claim by explicit ids leaves the remaining item pending.
    const partial = scheduler.claimDeliveries("sess-1", ["d-1"]);
    expect(partial.map((c) => c.delegationId)).toEqual(["d-1"]);
    expect(scheduler.listPendingDeliveries("sess-1")).toEqual([
      { sessionId: "sess-1", ids: ["d-2"] },
    ]);
  });

  it("disposeSession stops running subagents, clears state, and emits empty summaries", async () => {
    const statusEvents: Array<{ sessionId: string; summaries: SubagentLiveSummary[] }> = [];
    const readySessions: string[] = [];
    const scheduler = new SubagentScheduler({
      onStatusChanged: (sessionId, summaries) => statusEvents.push({ sessionId, summaries }),
      onDeliveriesReady: (sessionId) => readySessions.push(sessionId),
    });

    const running = makeDelegation({ delegationId: "d-run" });
    running.abortSpy.mockImplementation(() => {
      running.record.status = "stopped";
      scheduler.recordSettled("sess-gone", running.record);
      running.resolveCompletion();
    });
    const other = makeDelegation({ delegationId: "d-other" });

    scheduler.sessionDelegations("sess-gone").set("d-run", running.record);
    scheduler.sessionDelegations("sess-keep").set("d-other", other.record);

    await scheduler.disposeSession("sess-gone");

    expect(running.abortSpy).toHaveBeenCalledTimes(1);
    expect(readySessions).toEqual([]);
    expect(scheduler.listSummaries("sess-gone")).toEqual([]);
    expect(scheduler.hasActiveOrPending("sess-gone")).toBe(false);
    expect(statusEvents.at(-1)).toEqual({ sessionId: "sess-gone", summaries: [] });

    // Other session remains untouched.
    expect(scheduler.activeCount("sess-keep")).toBe(1);
    // Disposing an unknown session is a safe no-op.
    await expect(scheduler.disposeSession("sess-unknown")).resolves.toBeUndefined();
  });

  it("listSummaries returns summaries sorted descending by startedAt with accurate fields", () => {
    const scheduler = new SubagentScheduler();
    const older = makeDelegation({
      delegationId: "d-older",
      agentName: "explorer",
      modelId: "model-a",
      thinkingLevel: "low",
      status: "completed",
      startedAt: 1000,
      completedAt: 2500,
      turns: 3,
      toolCalls: 7,
      lastPhase: "writing",
      lastToolName: "Read",
      parentToolCallId: "ptc-old",
      taskTurnId: "turn-old",
      result: { status: "completed", report: "ok" },
    });
    const newer = makeDelegation({
      delegationId: "d-newer",
      agentName: "fixer",
      modelId: "model-b",
      thinkingLevel: "high",
      status: "failed",
      startedAt: 3000,
      completedAt: 3200,
      turns: 1,
      toolCalls: 0,
      stopRequested: true,
      result: {
        status: "failed",
        report: "",
        error: { code: "ERR", message: "Patch rejected" },
      },
    });

    scheduler.sessionDelegations("sess-s").set("d-older", older.record);
    scheduler.sessionDelegations("sess-s").set("d-newer", newer.record);

    const summaries = scheduler.listSummaries("sess-s");
    expect(summaries).toEqual([
      {
        delegationId: "d-newer",
        sessionId: "sess-s",
        agentName: "fixer",
        status: "failed",
        modelId: "model-b",
        thinkingLevel: "high",
        turns: 1,
        toolCalls: 0,
        startedAt: 3000,
        completedAt: 3200,
        stopRequested: true,
        errorCode: "SUBAGENT_UNKNOWN_FAILURE",
        error: "The subagent failed for an undetermined reason.",
      },
      {
        delegationId: "d-older",
        sessionId: "sess-s",
        agentName: "explorer",
        status: "completed",
        modelId: "model-a",
        thinkingLevel: "low",
        turns: 3,
        toolCalls: 7,
        phase: "writing",
        activeTool: "Read",
        startedAt: 1000,
        completedAt: 2500,
        parentToolCallId: "ptc-old",
        taskTurnId: "turn-old",
      },
    ]);
  });

  it("Stop All suppresses in-flight claimed deliveries against late requeueDeliveries and requeue preserves arrival order", async () => {
    const scheduler = new SubagentScheduler();
    const d1 = makeDelegation({ delegationId: "d1", status: "completed", result: { status: "completed", report: "r1" } });
    const d2 = makeDelegation({ delegationId: "d2", status: "completed", result: { status: "completed", report: "r2" } });
    const d3 = makeDelegation({ delegationId: "d3", status: "completed", result: { status: "completed", report: "r3" } });
    scheduler.sessionDelegations("sess-order").set("d1", d1.record);
    scheduler.sessionDelegations("sess-order").set("d2", d2.record);
    scheduler.sessionDelegations("sess-order").set("d3", d3.record);
    scheduler.recordSettled("sess-order", d1.record);
    scheduler.recordSettled("sess-order", d2.record);

    const claimed = scheduler.claimDeliveries("sess-order");
    expect(claimed.map((d) => d.delegationId)).toEqual(["d1", "d2"]);

    // d3 arrives while [d1, d2] are in-flight; requeuing [d1, d2] keeps [d1, d2] ahead of d3.
    scheduler.recordSettled("sess-order", d3.record);
    scheduler.requeueDeliveries("sess-order", claimed);
    expect(scheduler.listPendingDeliveries("sess-order")).toEqual([
      { sessionId: "sess-order", ids: ["d1", "d2", "d3"] },
    ]);

    // Claim again, then trigger Stop All before AGENT_BUSY requeues: must NOT re-enqueue.
    const claimedAgain = scheduler.claimDeliveries("sess-order");
    await scheduler.stop("sess-order", undefined, { suppressDelivery: true });
    scheduler.requeueDeliveries("sess-order", claimedAgain);
    expect(scheduler.listPendingDeliveries("sess-order")).toEqual([]);
  });

  it("requeues unacknowledged claims after the delivery lease and wakes Main", () => {
    vi.useFakeTimers();
    const ready: string[] = [];
    const scheduler = new SubagentScheduler(
      { onDeliveriesReady: (sessionId) => ready.push(sessionId) },
      { deliveryLeaseMs: 5_000 },
    );
    const { record } = makeDelegation({
      delegationId: "d-lease",
      status: "completed",
      result: { status: "completed", report: "report" },
    });
    scheduler.sessionDelegations("sess-lease").set(record.delegationId, record);
    scheduler.recordSettled("sess-lease", record);
    expect(ready).toEqual(["sess-lease"]);

    const claimed = scheduler.claimDeliveries("sess-lease");
    expect(claimed.map((item) => item.delegationId)).toEqual(["d-lease"]);
    expect(scheduler.hasActiveOrPending("sess-lease")).toBe(true);
    expect(scheduler.outstandingDeliveryCount("sess-lease")).toBe(1);
    expect(scheduler.listPendingDeliveries("sess-lease")).toEqual([]);
    expect(record.reportDelivered).toBe(true);

    vi.advanceTimersByTime(5_000);
    expect(scheduler.listPendingDeliveries("sess-lease")).toEqual([
      { sessionId: "sess-lease", ids: ["d-lease"] },
    ]);
    expect(ready).toEqual(["sess-lease", "sess-lease"]);
    expect(record.reportDelivered).toBe(false);

    const reclaimed = scheduler.claimDeliveries("sess-lease");
    expect(reclaimed).toHaveLength(1);
    expect(scheduler.ackDeliveries("sess-lease", ["d-lease"])).toEqual(["d-lease"]);
    expect(scheduler.hasActiveOrPending("sess-lease")).toBe(false);
    expect(scheduler.outstandingDeliveryCount("sess-lease")).toBe(0);
  });

  it("keeps a disposing tombstone, retries abort, and finalizes after an uncooperative delegate settles", async () => {
    vi.useFakeTimers();
    const statusEvents: Array<{ sessionId: string; summaries: SubagentLiveSummary[] }> = [];
    const ready: string[] = [];
    const scheduler = new SubagentScheduler({
      onStatusChanged: (sessionId, summaries) => statusEvents.push({ sessionId, summaries }),
      onDeliveriesReady: (sessionId) => ready.push(sessionId),
    });
    const stuck = makeDelegation({ delegationId: "d-stuck" });
    scheduler.sessionDelegations("sess-dispose").set("d-stuck", stuck.record);

    const disposing = scheduler.disposeSession("sess-dispose");
    expect(stuck.abortSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await disposing;
    expect(scheduler.listSummaries("sess-dispose")).toEqual([]);
    expect(scheduler.activeCount("sess-dispose")).toBe(1);
    expect(scheduler.hasActiveOrPending("sess-dispose")).toBe(true);
    expect(statusEvents.at(-1)).toEqual({ sessionId: "sess-dispose", summaries: [] });

    // The uncooperative stop is retried while the tombstone lives.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stuck.abortSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Once the delegate settles, the tombstone finalizes without queueing delivery.
    stuck.record.status = "stopped";
    stuck.record.completedAt = Date.now();
    stuck.resolveCompletion();
    scheduler.recordSettled("sess-dispose", stuck.record);
    expect(scheduler.hasActiveOrPending("sess-dispose")).toBe(false);
    expect(scheduler.activeCount("sess-dispose")).toBe(0);
    expect(scheduler.listPendingDeliveries("sess-dispose")).toEqual([]);
    expect(ready).toEqual([]);

    // A late settlement for an already disposed session must not recreate state.
    scheduler.recordSettled("sess-dispose", stuck.record);
    expect(scheduler.hasActiveOrPending("sess-dispose")).toBe(false);
    expect(scheduler.listPendingDeliveries("sess-dispose")).toEqual([]);
  });

  it("sidecar dispatch acknowledges claims idempotently, counts unacknowledged work, and rejects malformed ack ids", async () => {
    const scheduler = new SubagentScheduler();
    const { record } = makeDelegation({
      delegationId: "d-rpc",
      taskTurnId: "origin",
      status: "completed",
      completedAt: 2_000,
      result: { status: "completed", report: "rpc report" },
    });
    scheduler.sessionDelegations("sess-rpc").set(record.delegationId, record);
    scheduler.recordSettled("sess-rpc", record);
    expect(
      await dispatchSubagentSchedulerRpc("agent.prompt", { sessionId: "sess-rpc" }, scheduler),
    ).toEqual({ handled: false });
    const claimed = await dispatchSubagentSchedulerRpc(
      "agent.claimSubagentDeliveries",
      { sessionId: "sess-rpc", ids: ["d-rpc"] },
      scheduler,
    );
    expect(claimed).toMatchObject({ handled: true });
    const list = await dispatchSubagentSchedulerRpc(
      "agent.listSubagents",
      { sessionId: "sess-rpc" },
      scheduler,
    );
    expect(list).toMatchObject({
      handled: true,
      result: { pendingDeliveryCount: 1, hasActiveOrPending: true, pendingTurnIds: ["origin"] },
    });
    const accepted = await dispatchSubagentSchedulerRpc("agent.listSubagents", {
      sessionId: "sess-rpc", acceptedDeliveryIds: ["d-rpc"],
    }, scheduler);
    expect(accepted).toMatchObject({ result: { pendingDeliveryCount: 1, hasActiveOrPending: false, pendingTurnIds: [] } });
    expect(scheduler.hasActiveOrPending("sess-rpc", new Set(["other"]))).toBe(true);
    expect(scheduler.hasActiveOrPending("sess-rpc")).toBe(true);
    const ack = await dispatchSubagentSchedulerRpc(
      "agent.ackSubagentDeliveries",
      { sessionId: "sess-rpc", ids: ["d-rpc"] },
      scheduler,
    );
    expect(ack).toEqual({ handled: true, result: { ok: true, acknowledged: ["d-rpc"] } });
    expect(scheduler.hasActiveOrPending("sess-rpc")).toBe(false);
    // Retried acknowledgement stays idempotent.
    expect(
      await dispatchSubagentSchedulerRpc(
        "agent.ackSubagentDeliveries",
        { sessionId: "sess-rpc", ids: ["d-rpc"] },
        scheduler,
      ),
    ).toEqual({ handled: true, result: { ok: true, acknowledged: ["d-rpc"] } });
    await expect(
      dispatchSubagentSchedulerRpc(
        "agent.ackSubagentDeliveries",
        { sessionId: "sess-rpc", ids: [] },
        scheduler,
      ),
    ).rejects.toThrow("Invalid delegation IDs");
  });

  it("isolates a disposing tombstone from new delegations in the same session", async () => {
    vi.useFakeTimers();
    const onLifecycle = vi.fn();
    const scheduler = new SubagentScheduler({ onLifecycle });
    const old = makeDelegation({ delegationId: "d-old" });
    scheduler.sessionDelegations("sess-reuse").set("d-old", old.record);
    scheduler.recordStarted("sess-reuse", old.record);
    const disposing = scheduler.disposeSession("sess-reuse");
    expect(scheduler.listSummaries("sess-reuse")).toEqual([]);

    const fresh = makeDelegation({
      delegationId: "d-fresh",
      status: "completed",
      completedAt: 3_000,
      result: { status: "completed", report: "fresh report" },
    });
    scheduler.sessionDelegations("sess-reuse").set("d-fresh", fresh.record);
    expect(scheduler.listSummaries("sess-reuse").map((item) => item.delegationId)).toEqual([
      "d-fresh",
    ]);
    scheduler.recordSettled("sess-reuse", fresh.record);
    expect(scheduler.listPendingDeliveries("sess-reuse")).toEqual([
      { sessionId: "sess-reuse", ids: ["d-fresh"] },
    ]);
    expect(scheduler.activeCount("sess-reuse")).toBe(1);
    expect(scheduler.hasActiveOrPending("sess-reuse")).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);
    await disposing;
    // Tombsone still tracks the old delegate after the fresh session work settled.
    const claimed = scheduler.claimDeliveries("sess-reuse");
    expect(claimed.map((item) => item.delegationId)).toEqual(["d-fresh"]);
    expect(scheduler.ackDeliveries("sess-reuse", ["d-fresh"])).toEqual(["d-fresh"]);

    old.record.status = "stopped";
    old.record.completedAt = 3_500;
    old.resolveCompletion();
    scheduler.recordSettled("sess-reuse", old.record);
    scheduler.recordSettled("sess-reuse", old.record);
    expect(onLifecycle).toHaveBeenCalledTimes(2);
    expect(onLifecycle.mock.calls[1][0]).toMatchObject({ phase: "settled", summary: { delegationId: "d-old", status: "stopped" } });
    expect(onLifecycle.mock.calls[1][0]).not.toHaveProperty("delivery");
    expect(scheduler.activeCount("sess-reuse")).toBe(0);
    expect(scheduler.hasActiveOrPending("sess-reuse")).toBe(false);
    // The fresh session state survived the old tombstone cleanup.
    expect(scheduler.listSummaries("sess-reuse").map((item) => item.delegationId)).toEqual([
      "d-fresh",
    ]);
  });

  it("consumes lease-requeued pending items when a late acknowledgement arrives", () => {
    vi.useFakeTimers();
    const scheduler = new SubagentScheduler(undefined, { deliveryLeaseMs: 5_000 });
    const { record } = makeDelegation({
      delegationId: "d-late",
      status: "completed",
      completedAt: 2_000,
      result: { status: "completed", report: "late report" },
    });
    scheduler.sessionDelegations("sess-late").set(record.delegationId, record);
    scheduler.recordSettled("sess-late", record);
    expect(scheduler.claimDeliveries("sess-late")).toHaveLength(1);
    vi.advanceTimersByTime(5_000);
    expect(scheduler.listPendingDeliveries("sess-late")).toEqual([
      { sessionId: "sess-late", ids: ["d-late"] },
    ]);
    expect(scheduler.ackDeliveries("sess-late", ["d-late"])).toEqual(["d-late"]);
    expect(scheduler.listPendingDeliveries("sess-late")).toEqual([]);
    expect(scheduler.hasActiveOrPending("sess-late")).toBe(false);
    expect(record.reportDelivered).toBe(true);
  });
});
