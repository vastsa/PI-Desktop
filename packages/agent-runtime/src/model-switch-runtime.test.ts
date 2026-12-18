import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEventEnvelope, ContextCompactionRecord, PlanExecution, UiMessage } from "@pi-desktop/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import { restoreSessionHistory } from "./session-history-restore.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function sse(model: string, tool: boolean | { name: string; args: Record<string, unknown> } = false, input = 10, cached = 0, text = `Completed by ${model}`): Response {
  const delta = tool ? { tool_calls: [{ index: 0, id: "read-once", type: "function", function: {
    name: tool === true ? "Read" : tool.name, arguments: JSON.stringify(tool === true ? { path: "notes.txt" } : tool.args),
  } }] } : { content: text };
  return new Response(`data: ${JSON.stringify({ id: `reply-${model}`, object: "chat.completion.chunk", model,
    choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: input, completion_tokens: 4, total_tokens: input + 4, prompt_tokens_details: { cached_tokens: cached } },
  })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}
const provider = (modelId: string): RuntimeProviderConfig => ({
  id: `provider-${modelId}`, name: modelId, modelId, apiKey: `key-${modelId}`,
  baseUrl: "https://fixture.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off"],
  headers: { "x-target": modelId },
});
function fixture(options: {
  mode?: "agent" | "ptc";
  appendSystem?: () => void;
  first?: (body: Record<string, unknown>) => Promise<Response>;
  next?: (body: Record<string, unknown>, signal?: AbortSignal | null) => Response | Promise<Response>;
  result?: string;
  toolRequest?: number;
  compaction?: boolean;
  history?: UiMessage[];
  restored?: Awaited<ReturnType<typeof restoreSessionHistory>>;
  readArchive?: (params: unknown) => unknown;
  settleWorktree?: () => Promise<void>;
  initial?: RuntimeProviderConfig;
  subagents?: ConstructorParameters<typeof DesktopAgentRuntime>[0]["subagents"];
  pluginTools?: ConstructorParameters<typeof DesktopAgentRuntime>[0]["pluginTools"];
  trustedExtensions?: ConstructorParameters<typeof DesktopAgentRuntime>[0]["trustedExtensions"];
  readPluginModelContext?: ConstructorParameters<typeof DesktopAgentRuntime>[0]["readPluginModelContext"];
  onRequest?: (body: Record<string, unknown>, signal?: AbortSignal | null) => Response | Promise<Response>;
  persist?: (checkpoint: ContextCompactionRecord) => Promise<void>;
} = {}) {
  const entered = barrier(); const release = barrier();
  const requests: { body: Record<string, unknown>; headers: Headers; url: string }[] = [];
  const events: AgentEventEnvelope[] = [];
  const checkpoints: ContextCompactionRecord[] = [];
  const bindings: string[][] = [];
  const bindingTargets: unknown[] = [];
  let tools = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ body, headers: new Headers(init?.headers), url: String(input) });
    if (options.onRequest) return options.onRequest(body, init?.signal);
    if (requests.length === 1 && options.first) return options.first(body);
    if (requests.length > 1 && options.next) return options.next(body, init?.signal);
    return sse(String(body.model), requests.length === (options.toolRequest ?? 1));
  });
  const runtime = new DesktopAgentRuntime({
    sessionId: "switch-session", mode: options.mode ?? "agent", provider: options.initial ?? provider("A"), history: options.history, subagents: options.subagents, pluginTools: options.pluginTools, thinkingLevel: "off",
    ...options.restored,
    ...(options.settleWorktree ? { workspaceRoot: tmpdir() } : {}),
    trustedExtensions: options.trustedExtensions, readPluginModelContext: options.readPluginModelContext,
    compactionSettings: { enabled: options.compaction ?? false, reserveTokens: 0, keepRecentTokens: 0 },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "tools.fileBatchCapabilities") {
        return { version: 1, supported: false } as T;
      }
      if (method === "session.appendMessage") {
        if ((params as { message?: UiMessage }).message?.modelSystem) options.appendSystem?.();
        return undefined as T;
      }
      if (method === "backgroundJobs.capabilities") return { version: 1, supported: false } as T;
      if (method === "session.get" && options.readArchive) return options.readArchive(params) as T;
      if (method === "worktree.delegate.create") return {} as T;
      if (method === "worktree.delegate.settle" && options.settleWorktree) {
        await options.settleWorktree();
        return { settlement: { result: "retained" } } as T;
      }
      if (method === "session.appendCompaction") {
        const { compaction } = params as { compaction: ContextCompactionRecord };
        checkpoints.push(compaction);
        await options.persist?.(compaction);
        return undefined as T;
      }
      if (method === "tools.execute") {
        tools++; entered.resolve(); await release.promise;
        return { ok: true, content: [{ type: "text", text: options.result ?? "barrier-result-42" }] } as T;
      }
      throw new Error(`Unexpected host method ${method}`);
    } }, onEvent: event => events.push(event), onModelBindings: (ids, target) => { bindings.push(ids); bindingTargets.push(target); },
  });
  return { runtime, entered, release, requests, events, checkpoints, bindings, bindingTargets, tools: () => tools,
    select: (model: string, version = 1, binding = provider(model)) => runtime.queueModelSelection({
      turnId: "durable-turn", version, provider: binding, thinkingLevel: "off", fastMode: false,
    }),
    prompt: () => runtime.prompt("Read notes and finish", "user-1", "durable-turn"),
  };
}

// Only external network and Host I/O are mocked. Pi and runtime wiring are real.
afterEach(() => vi.restoreAllMocks());

describe("active task model selection", () => {
  it("keeps one tool result and durable turn, attributing real A and B replies and usage", async () => {
    const f = fixture();
    try {
      const running = f.prompt(); await f.entered.promise;
      expect(f.select("B").state).toBe("queued");
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B"]);
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer key-B");
      expect(f.requests[1].headers.get("x-target")).toBe("B");
      expect(JSON.stringify(f.requests[1].body)).toContain("barrier-result-42");
      expect(f.tools()).toBe(1);
      const replies = f.events.flatMap(({ event }) => event.type === "message_end" && event.message.role === "assistant" ? [event.message.modelId] : []);
      expect(replies).toContain("A"); expect(replies).toContain("B");
      const usage = f.events.flatMap(({ event }) => event.type === "usage" ? [event.usage.modelId] : []);
      expect(usage).toEqual(["A", "B"]);
      expect(f.events.filter(({ event }) => event.type === "message_end").every(event => event.turnId === "durable-turn")).toBe(true);
      expect(f.events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied")).toBe(true);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  it("reports a rejected PTC activation snapshot before dispatch without exposing the Host error", async () => {
    const entered = barrier(); const release = barrier();
    let rejectSnapshot = false;
    const f = fixture({ mode: "ptc", first: async () => {
      entered.resolve(); await release.promise;
      return sse("A", { name: "ToolSearch", args: { query: "Read" } });
    }, appendSystem: () => { if (rejectSnapshot) throw new Error("private storage path"); } });
    try {
      const running = f.prompt();
      expect(await Promise.race([entered.promise.then(() => true), running.then(() => false)])).toBe(true);
      f.select("B"); rejectSnapshot = true; release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A"]);
      const events = f.events.map(({ event }) => event);
      expect(events).toContainEqual(expect.objectContaining({ type: "error", error: expect.objectContaining({
        code: "INTERNAL", details: expect.objectContaining({ phase: "request-preparation" }),
      }) }));
      expect(events.flatMap(event => event.type === "status" && event.status.isRunning && event.status.modelSwitch
        ? [event.status.modelSwitch] : [])).toContainEqual(expect.objectContaining({ modelId: "B", state: "failed", error: "INTERNAL" }));
    } finally { release.resolve(); await f.runtime.dispose(); }
  });
  it("uses latest accepted B to C selection without dispatching B", async () => {
    const f = fixture();
    try {
      const running = f.prompt(); await f.entered.promise;
      f.select("B"); f.select("C", 2);
      expect(() => f.select("B", 1)).toThrow("Stale");
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "C"]);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  it("leaves a completed first request on A and issues no extra request for saved B", async () => {
    const started = barrier(); const release = barrier();
    const f = fixture({ first: async body => { started.resolve(); await release.promise; return sse(String(body.model)); } });
    try {
      const running = f.prompt(); await started.promise;
      f.select("B");
      expect(f.bindings.at(-1)).toEqual(["provider-A", "provider-B"]);
      release.resolve(); await running;
      expect(f.bindingTargets.at(-1)).toEqual({ turnId: "durable-turn", settled: true });
      expect(f.bindings.at(-1)).toEqual(["provider-A"]);
      expect(f.requests.map(request => request.body.model)).toEqual(["A"]);
      expect(f.events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied")).toBe(false);
    } finally { release.resolve(); await f.runtime.dispose(); }
  });
  it("keeps inner transport retries on A after B is queued", async () => {
    const started = barrier(); const release = barrier();
    const f = fixture({ first: async () => { started.resolve(); await release.promise;
      return new Response('{"error":{"message":"busy"}}', { status: 503, headers: { "retry-after": "0" } }); } });
    try {
      const running = f.prompt(); await started.promise;
      f.select("B"); release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "A"]);
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer key-A");
    } finally { release.resolve(); await f.runtime.dispose(); }
  });
  it("strips the target no-auth placeholder instead of reusing A's key", async () => {
    const f = fixture();
    try {
      const running = f.prompt(); await f.entered.promise;
      f.select("B", 1, { ...provider("B"), authKind: "none", apiKey: "" });
      f.release.resolve(); await running;
      expect(f.requests[1].headers.has("authorization")).toBe(false);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  it("keeps outer agent.continue recovery on A, then applies pending B after its tool", async () => {
    vi.useFakeTimers();
    const started = barrier(); const failStream = barrier();
    const f = fixture({ toolRequest: 2, first: async () => {
      const chunk = `data: ${JSON.stringify({ id: "partial-A", object: "chat.completion.chunk", model: "A",
        choices: [{ index: 0, delta: { content: "partial from A" }, finish_reason: null }] })}\n\n`;
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({ async pull(controller) {
        if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode(chunk)); started.resolve(); }
        else { await failStream.promise; controller.error(new Error("terminated")); }
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    try {
      const running = f.prompt(); await started.promise;
      f.select("B"); failStream.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      await f.entered.promise;
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "A", "B"]);
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer key-A");
      expect(f.requests[1].headers.get("x-target")).toBe("A");
      expect(f.events.some(({ event }) => event.type === "status" && event.status.activity?.phase === "retrying")).toBe(true);
      expect(f.requests[2].headers.get("authorization")).toBe("Bearer key-B");
      expect(JSON.stringify(f.requests[2].body)).toContain("barrier-result-42");
      expect(f.tools()).toBe(1);
      expect(f.events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied")).toBe(true);
    } finally { failStream.resolve(); f.release.resolve(); await f.runtime.dispose(); vi.useRealTimers(); }
  });
  it("rejects a smaller target context before adapter dispatch when compression is disabled", async () => {
    const f = fixture({ result: "x".repeat(18000) });
    try {
      const running = f.prompt(); await f.entered.promise;
      f.select("B", 1, { ...provider("B"), modelConfig: { source: "generic", name: "small", baseUrl: "https://fixture.invalid/v1",
        reasoning: false, input: ["text"], contextWindow: 500, maxTokens: 100 } });
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A"]);
      expect(f.events.some(({ event }) => event.type === "error" && /CONTEXT_TOO_LARGE|context exceeds/.test(event.error.message))).toBe(true);
      expect(f.events.some(({ event }) => event.type === "status" && event.status.isRunning && event.status.modelSwitch?.state === "failed" &&
        event.status.modelSwitch.modelId === "B" && event.status.modelSwitch.error === "CONTEXT_TOO_LARGE")).toBe(true);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  const small = (model: string) => ({ ...provider(model), modelConfig: {
    source: "generic" as const, name: model, baseUrl: "https://fixture.invalid/v1",
    reasoning: false, input: ["text" as const], contextWindow: 32_000, maxTokens: 1_024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } });
  const largeHistory: UiMessage[] = [{
    id: "previous-input", role: "user", content: "Previous run. ".repeat(5_000),
    status: "complete", createdAt: "2026-12-01T00:00:00.000Z",
  }];
  const approved: PlanExecution = {
    id: "approved", proposalId: "proposal", sessionId: "switch-session", kind: "plan",
    plan: "Verify the sample files.", title: "Sample plan", question: "Proceed?",
    artifact: { relativePath: ".pi/plan/sample.md", sha256: "fixture", sizeBytes: 24 },
    targetPermissionMode: "auto", state: "running",
  };

  it("keeps the B summary and persisted checkpoint on B while C receives steering", async () => {
    const summary = barrier(); const releaseSummary = barrier();
    const saving = barrier(); const releaseSave = barrier();
    const f = fixture({ compaction: true, result: "Inventory record. ".repeat(3_400), first: async () => sse("A", true),
      next: async body => {
        if (body.model === "B") { summary.resolve(); await releaseSummary.promise; }
        return sse(String(body.model));
      },
      persist: async () => { saving.resolve(); await releaseSave.promise; },
    });
    try {
      const running = f.prompt(); await f.entered.promise;
      f.select("B", 1, small("B")); f.release.resolve();
      await summary.promise;
      f.select("C", 2);
      const correction = "Use the verified inventory for your conclusion.";
      expect(f.runtime.steer({ text: correction }, "durable-turn", {
        id: "correction", role: "user", content: correction, steering: true,
        createdAt: new Date().toISOString(),
      }).accepted).toBe(true);
      expect(f.bindings.at(-1)).toEqual(expect.arrayContaining(["provider-A", "provider-B", "provider-C"]));
      releaseSummary.resolve();
      expect(await Promise.race([saving.promise.then(() => "saving"), running.then(() => ({
        requests: f.requests.map(request => request.body.model),
        events: f.events.flatMap(({ event }) => event.type === "error" || event.type === "compaction_end" ? [event] : []),
      }))])).toBe("saving");
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B"]);
      expect(f.checkpoints).toEqual([expect.objectContaining({ modelId: "B", providerId: "provider-B",
        summary: expect.stringContaining("Completed by B"), usage: expect.objectContaining({ input: 10 }) })]);
      expect(f.bindings.at(-1)).toContain("provider-B");
      releaseSave.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B", "C"]);
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer key-B");
      expect(f.requests[2].headers.get("authorization")).toBe("Bearer key-C");
      const messages = JSON.stringify(f.requests[2].body.messages);
      expect(messages).toContain("Completed by B");
      expect(messages).toContain(correction);
      expect(messages.indexOf("Completed by B")).toBeLessThan(messages.indexOf(correction));
      expect(f.bindings.at(-1)).not.toContain("provider-B");
      expect(f.tools()).toBe(1);
      expect(f.events.flatMap(({ event }) => event.type === "usage" ? [event.usage.modelId] : [])).toEqual(["A", "B", "C"]);
      expect(f.events.flatMap(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied" ? [event.status.modelSwitch.modelId] : [])).not.toContain("B");
      expect(f.events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied" && event.status.modelSwitch.modelId === "C")).toBe(true);
    } finally { f.release.resolve(); releaseSummary.resolve(); releaseSave.resolve(); await f.runtime.dispose(); }
  });

  it.each(["ordinary", "approved"])("applies the latest choice on the first %s request after preflight summary", async entry => {
    const summary = barrier(); const release = barrier();
    const f = fixture({ initial: small("A"), history: largeHistory, compaction: true,
      first: async () => { summary.resolve(); await release.promise; return sse("A"); },
    });
    try {
      const running = entry === "approved" ? f.runtime.executeApprovedPlan(approved, "durable-turn") : f.prompt();
      await summary.promise; f.select("B"); f.select("C", 2); release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "C"]);
      expect(f.checkpoints[0]).toMatchObject({ modelId: "A", details: { retainedTailMode: entry === "approved" ? "active_turn" : "completed_turn" } });
      expect(JSON.stringify(f.requests[1].body)).toContain(entry === "approved" ? approved.plan : "Read notes and finish");
    } finally { release.resolve(); await f.runtime.dispose(); }
  });

  it.each(["persist failure", "Stop", "late undersized target"])("keeps smaller-target compaction %s local", async outcome => {
    const summary = barrier(); const release = barrier();
    const f = fixture({ compaction: true, result: "Inventory record. ".repeat(3_400), first: async () => sse("A", true),
      next: async (body, signal) => {
        summary.resolve(); await release.promise; signal?.throwIfAborted(); return sse(String(body.model));
      },
      persist: async () => { if (outcome === "persist failure") throw new Error("synthetic storage failure"); },
    });
    try {
      const running = f.prompt(); await f.entered.promise;
      f.select("B", 1, small("B")); f.release.resolve(); await summary.promise;
      const stop = outcome === "Stop" ? f.runtime.abort() : undefined;
      if (outcome === "late undersized target") {
        f.select("C", 2, { ...small("C"), modelConfig: { ...small("C").modelConfig, contextWindow: 500 } });
      }
      release.resolve(); await running; await stop;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B"]);
      const failures = f.events.flatMap(({ event }) => event.type === "status" && event.status.isRunning && event.status.modelSwitch?.state === "failed"
        ? [event.status.modelSwitch.modelId] : []);
      expect([...new Set(failures)]).toEqual(outcome === "Stop" ? [] : [outcome === "persist failure" ? "B" : "C"]);
      expect(f.tools()).toBe(1);
      const errors = f.events.flatMap(({ event }) => event.type === "error" ? [event.error] : []);
      if (outcome === "Stop") {
        expect(errors).toEqual([]);
        expect(f.checkpoints).toEqual([]);
        expect(f.events.some(({ event }) => event.type === "compaction_end" && event.error?.code === "TURN_ABORTED")).toBe(true);
      } else expect(errors).toEqual([expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED", retriable: false })]);
    } finally { release.resolve(); f.release.resolve(); await f.runtime.dispose(); }
  });

  it.each([false, true])("budgets a deferred declaration activated by late steering (activate %s)", async activate => {
    const saving = barrier(); const release = barrier();
    const f = fixture({
      compaction: true, result: "Inventory record. ".repeat(3_400),
      pluginTools: [{ name: "plugin_inventory_lookup", mcpServerId: "inventory",
        parameters: { type: "object", properties: { query: { type: "string", description: "Inventory property. ".repeat(3_900) } } } }],
      persist: async () => { saving.resolve(); await release.promise; },
    });
    try {
      const running = f.prompt(); await f.entered.promise;
      f.select("B", 1, small("B")); f.release.resolve();
      await Promise.race([saving.promise, running.then(() => { throw new Error("B checkpoint did not reach persistence"); })]);
      f.select("C", 2, small("C"));
      const text = "Finish using the revised inventory scope.";
      expect(f.runtime.steer({ text, ...(activate ? { mcpServerIds: ["inventory"] } : {}) }, "durable-turn", {
        id: "late-steering", role: "user", content: text, steering: true, createdAt: new Date().toISOString(),
      }).accepted).toBe(true);
      release.resolve(); await running;
      expect(f.checkpoints).toHaveLength(1);
      expect(f.requests.map(request => request.body.model)).toEqual(activate ? ["A", "B"] : ["A", "B", "C"]);
      if (activate) {
        expect(f.events.flatMap(({ event }) => event.type === "error" ? [event.error] : [])).toEqual([
          expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED", retriable: false, details: { origin: "local" } }),
        ]);
      } else expect(JSON.stringify(f.requests[2].body.messages)).toContain(text);
    } finally { release.resolve(); f.release.resolve(); await f.runtime.dispose(); }
  });

  it.each(["silent", "progress", "overflow"])("freezes the failed binding through %s recovery", async kind => {
    const started = barrier();
    const release = barrier();
    const f = fixture({
      compaction: kind === "overflow", toolRequest: kind === "overflow" ? 3 : 2,
      first: async () => {
        started.resolve(); await release.promise;
        if (kind === "overflow") {
          return new Response(JSON.stringify({ error: { code: "context_length_exceeded", message: "This model's maximum context length was exceeded" } }), { status: 400 });
        }
        return sse("A", false, 10, 0, kind === "silent" ? "" : "Staged YAML complete. Writing Owner Note now.");
      },
      ...(kind === "overflow" ? { next: (body: Record<string, unknown>) =>
        sse(String(body.model), !JSON.stringify(body.messages).includes("<conversation>") && body.model === "A") } : {}),
    });
    try {
      const running = kind === "progress" ? f.runtime.executeApprovedPlan(approved, "durable-turn") : f.prompt();
      await started.promise;
      f.select("B"); release.resolve();
      await Promise.race([f.entered.promise, running.then(() => { throw new Error(`No tool after ${kind} recovery`); })]);
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(kind === "overflow" ? ["A", "A", "A", "B"] : ["A", "A", "B"]);
      expect(f.requests.slice(0, -1).every(request => request.headers.get("authorization") === "Bearer key-A")).toBe(true);
      expect(f.requests.at(-1)?.headers.get("authorization")).toBe("Bearer key-B");
      expect(f.tools()).toBe(1);
      if (kind === "overflow") expect(f.checkpoints).toHaveLength(1);
    } finally { release.resolve(); f.release.resolve(); await f.runtime.dispose(); }
  });

  it.each(["unchanged", "queued", "idle save"])("keeps cache warming scoped to the accepted model choice (%s)", async choice => {
    const started = barrier(); const release = barrier();
    const f = fixture({ first: async () => {
      started.resolve(); await release.promise; return sse("A", false, 2_048, 2_048);
    } });
    vi.useFakeTimers();
    try {
      f.runtime.setCacheWarmingEnabled(true);
      f.runtime.setCacheWarmingForeground(true);
      const running = f.prompt(); await started.promise;
      if (choice === "queued") f.select("B");
      release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A"]);
      // The idle-save IPC calls the same runtime capability through the sidecar.
      if (choice === "idle save") f.runtime.invalidateCacheWarming();
      await vi.advanceTimersByTimeAsync(270_000);
      expect(f.requests.map(request => request.body.model)).toEqual(choice === "unchanged" ? ["A", "A"] : ["A"]);
      if (choice === "unchanged") expect(f.requests[1].body.max_tokens ?? f.requests[1].body.max_completion_tokens).toBe(1);
      expect(f.events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied")).toBe(false);
    } finally { release.resolve(); await f.runtime.dispose(); vi.useRealTimers(); }
  });

  it.each([false, true])("keeps the existing child's A binding while the parent uses B (lazy archive: %s)", async archive => {
    const childStarted = barrier(); const parentSwitched = barrier(); const releaseChild = barrier();
    let parentRequests = 0;
    let archiveReads = 0;
    const oldTask: UiMessage = {
      id: "archived-task-row", role: "tool", content: "Archived result", createdAt: "2026-12-01T00:00:00.000Z",
      toolCallId: "archived-task-call", toolName: "Task", toolArgs: { agent: "reader", task: "Archived inspection objective" },
      toolResult: { details: { delegationId: "archived-delegation", status: "completed" } },
    };
    const f = fixture({
      compaction: archive, result: archive ? "Inventory record. ".repeat(3_400) : undefined,
      readArchive: params => {
        expect(archive).toBe(true);
        expect(params).toMatchObject({ id: "switch-session", messageRevision: null });
        archiveReads++;
        return { session: { messages: [oldTask], messageStart: 0, messageEnd: 1, hasMoreBefore: false, messageRevision: "archived" } };
      },
      subagents: [{ name: "reader", description: "Read sample files", tools: ["Read"],
        prompt: "Inspect the sample files and report.", source: "builtin" }],
      onRequest: async body => {
        if (body.model === "A" && !JSON.stringify(body.tools ?? []).includes('"name":"Task"') && JSON.stringify(body.messages).includes("Unique child inspection brief")) {
          childStarted.resolve(); await releaseChild.promise;
          return sse("A", false, 10, 0, "Child inspection completed.");
        }
        parentRequests++;
        if (parentRequests === 1) return sse("A", { name: "Task", args: { agent: "reader", task: "Unique child inspection brief" } });
        if (parentRequests === 2) return sse("A", true);
        if (archive && parentRequests === 3) return sse("B", false, 10, 0, "Checkpoint while the child is active.");
        if (archive && parentRequests === 4) {
          expect(archiveReads).toBe(0);
          expect(f.checkpoints).toHaveLength(1);
          return sse("B", { name: "TaskList", args: {} });
        }
        if (body.model === "B") parentSwitched.resolve();
        return sse(String(body.model));
      },
    });
    try {
      const running = f.prompt();
      await Promise.race([childStarted.promise, running.then(() => { throw new Error("Delegate did not start"); })]);
      await f.entered.promise;
      f.select("B", 1, archive ? small("B") : provider("B")); f.release.resolve();
      await parentSwitched.promise;
      expect(f.requests.at(-1)?.body.model).toBe("B");
      expect(f.bindings.at(-1)).toEqual(expect.arrayContaining(["provider-A", "provider-B"]));
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer key-A");
      if (archive) {
        const messages = JSON.stringify(f.requests.at(-1)?.body.messages);
        expect(archiveReads).toBe(1);
        const taskList = f.events.find(({ event }) => event.type === "tool_start" && event.toolName === "TaskList")?.event;
        const list = f.events.find(({ event }) => event.type === "tool_end" &&
          taskList?.type === "tool_start" && event.toolCallId === taskList.toolCallId)?.event;
        expect(list).toMatchObject({ type: "tool_end", isError: false, result: { details: {
          delegations: [expect.objectContaining({ agent: "reader", modelId: "A", status: "running" })],
          resumable: [expect.objectContaining({ delegationId: "archived-delegation", objective: "Archived inspection objective" })],
        } } });
        expect(messages).toContain("archived-delegation");
        expect(messages).toContain("Checkpoint while the child is active.");
      }
      releaseChild.resolve(); await running;
      expect(f.requests.filter(request => request.body.model === "A")).toHaveLength(3);
      expect(f.bindings.at(-1)).not.toContain("provider-A");
    } finally { releaseChild.resolve(); f.release.resolve(); await f.runtime.dispose(); }
  });

  it("converts A's tool history for target Responses with OAuth, thinking and fast-mode options", async () => {
    const f = fixture({ next: () => new Response(`event: response.output_item.added\ndata: ${JSON.stringify({
      type: "response.output_item.added", output_index: 0, item: { id: "item-B", type: "message", role: "assistant", content: [], status: "in_progress" },
    })}\n\nevent: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "item-B", output_index: 0, content_index: 0, delta: "B done" })}\n\nevent: response.completed\ndata: ${JSON.stringify({
      type: "response.completed", response: { id: "response-B", object: "response", status: "completed", output: [{ id: "item-B", type: "message", role: "assistant", content: [{ type: "output_text", text: "B done" }], status: "completed" }],
        usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14 } },
    })}\n\n`, { headers: { "content-type": "text/event-stream" } }) });
    try {
      const running = f.prompt(); await f.entered.promise;
      f.runtime.queueModelSelection({ turnId: "durable-turn", version: 1,
        provider: { ...provider("B"), apiStyle: "responses", authKind: "oauth", apiKey: "oauth-target",
          supportsReasoning: true, supportedThinkingLevels: ["off", "high"] }, thinkingLevel: "high", fastMode: true });
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B"]);
      expect(f.requests[1].headers.get("authorization")).toBe("Bearer oauth-target");
      expect(f.requests[1].body.reasoning).toMatchObject({ effort: "high" });
      expect(f.requests[1].body.service_tier).toBe("priority");
      expect(JSON.stringify(f.requests[1].body.input)).toContain("barrier-result-42");
      expect(JSON.stringify(f.requests[1].body.input)).toContain("function_call_output");
      expect(f.tools()).toBe(1);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
  it("attributes target authorization rejection to B without replaying tools or A", async () => {
    const f = fixture({ next: () => new Response('{"error":{"message":"invalid API key"}}', { status: 401 }) });
    try {
      const running = f.prompt(); await f.entered.promise; f.select("B");
      f.release.resolve(); await running;
      expect(f.requests.map(request => request.body.model)).toEqual(["A", "B"]);
      expect(f.tools()).toBe(1);
      expect(f.events.some(({ event }) => event.type === "message_end" && event.message.role === "assistant" &&
        event.message.modelId === "B" && event.message.status === "error")).toBe(true);
    } finally { f.release.resolve(); await f.runtime.dispose(); }
  });
});

it.each([false, true])("isolates provider headers across A retry and B (mutating hook: %s)", async mutate => {
  const root = await mkdtemp(join(tmpdir(), "pi-model-switch-headers-"));
  const entry = join(root, "extension.mjs");
  await writeFile(entry, `export default pi => pi.on("before_provider_headers", ({ headers }) => {
    ${mutate ? 'headers["x-extension-a"] = headers["x-gateway-a"];' : ""}
  });`);
  const retryEntered = barrier(), allowRetry = barrier();
  const f = fixture({ initial: { ...provider("A"), baseUrl: "http://127.0.0.1:9001/v1",
    headers: { "x-target": "A", "x-gateway-a": "only-A" } },
    first: async () => {
      retryEntered.resolve(); await allowRetry.promise;
      return new Response('{"error":{"message":"busy"}}', { status: 503, headers: { "retry-after": "0" } });
    }, next: body => sse(String(body.model), body.model === "A"),
    trustedExtensions: [{ id: entry, entry, root, label: "Header fixture", source: "plugin" }],
  });
  try {
    await f.runtime.loadTrustedExtensions();
    const running = f.prompt(); await retryEntered.promise;
    f.select("B", 1, { ...provider("B"), baseUrl: "http://127.0.0.1:9002/v1" });
    allowRetry.resolve(); f.release.resolve(); await running;
    expect(f.requests.map(({ body }) => body.model)).toEqual(["A", "A", "B"]);
    const [, retry, next] = f.requests;
    expect(new URL(retry.url).port).toBe("9001");
    expect(retry.headers.get("authorization")).toBe("Bearer key-A");
    expect(retry.headers.get("x-gateway-a")).toBe("only-A");
    expect(retry.headers.get("x-target")).toBe("A");
    expect(retry.headers.get("x-extension-a")).toBe(mutate ? "only-A" : null);
    expect(new URL(next.url).port).toBe("9002");
    expect(next.headers.get("authorization")).toBe("Bearer key-B");
    expect(next.headers.get("x-target")).toBe("B");
    expect(next.headers.has("x-gateway-a")).toBe(false);
    expect(next.headers.has("x-extension-a")).toBe(false);
  } finally {
    allowRetry.resolve(); f.release.resolve(); await f.runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])("checks the final B budget with host plugin contributions (oversize: %s)", async oversize => {
  const f = fixture({ compaction: true, readPluginModelContext: async ({ modelKey }) => ({ hasProviders: true,
    contributions: modelKey === "provider-B/B" ? Array.from({ length: oversize ? 8 : 1 }, (_, i) => ({
      pluginId: `fixture-${i}`, text: oversize ? "測".repeat(1_350) : "reference-data",
    })) : [],
  }) });
  try {
    const running = f.prompt();
    expect(await Promise.race([f.entered.promise.then(() => "tool"), running.then(() => f.events.at(-1))])).toBe("tool");
    f.select("B", 1, { ...provider("B"), modelConfig: { source: "generic", name: "B", reasoning: false,
      baseUrl: "https://fixture.invalid/v1", input: ["text"], contextWindow: 16_000, maxTokens: 100,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } });
    f.release.resolve(); await running;
    expect(f.requests.map(({ body }) => body.model)).toEqual(oversize ? ["A"] : ["A", "B"]);
    const events = f.events.map(({ event }) => event);
    expect(events.some(event => event.type === "status" && event.status.modelSwitch?.state === "applied")).toBe(!oversize);
    expect(events.some(event => event.type === "status" && event.status.isRunning && event.status.modelSwitch?.state === "failed" &&
      event.status.modelSwitch.modelId === "B")).toBe(oversize);
    expect(f.checkpoints).toHaveLength(0);
    expect(f.tools()).toBe(1);
    if (oversize) expect(events).toContainEqual(expect.objectContaining({ type: "error", error: expect.objectContaining({
      code: "INTERNAL", retriable: false, details: expect.objectContaining({ origin: "local", phase: "context-validation" }),
    }) }));
    else expect(JSON.stringify(f.requests[1].body)).toContain("reference-data");
  } finally { f.release.resolve(); await f.runtime.dispose(); }
});

it.each([false, true])("projects restored checkpoint reasoning for final B (replay: %s)", async replay => {
  const createdAt = "2026-12-01T00:00:00.000Z";
  const retained = "checkpoint-reasoning-marker";
  const steering = "B must use this correction exactly once.";
  const withReplay = (id: string, enabled: boolean): RuntimeProviderConfig => ({ ...provider(id), modelConfig: {
    source: "models.dev", name: id, baseUrl: "https://fixture.invalid/v1", reasoning: enabled,
    input: ["text"], contextWindow: 100_000, maxTokens: 1_024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: enabled },
  } });
  const row = (id: string, content: string): UiMessage => ({ id, role: "user", content, status: "complete", createdAt });
  const checkpoint: ContextCompactionRecord = {
    id: "checkpoint", throughMessageId: "user-1", summary: "checkpoint-marker", tokensBefore: 500, createdAt,
    details: { retainedTailMode: "active_turn", retainedReasoning: [{ thinking: retained, text: "checkpoint answer" }] },
    retainedTail: [{ role: "user", content: "Retained user message", timestamp: Date.parse(createdAt) }],
  };
  const cursor = { position: 1, generation: "checkpoint-snapshot" };
  const pages: unknown[] = [];
  const restored = await restoreSessionHistory({ async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    expect(method).toBe("session.restoreContext");
    expect(params.excludeMessageIds).toEqual(["user-1"]);
    pages.push(params.cursor);
    return { session: params.cursor
      ? { messages: [row("recent", "Recent context after checkpoint")], excludedCheckpointAnchor: 0, readBytes: 32 }
      : { messages: [row("older", "Archived task marker")], compaction: checkpoint, nextCursor: cursor, readBytes: 32 },
    } as T;
  } }, "switch-session", { currentPrompt: "Read notes and finish", userMessageId: "user-1", attachmentContext: { supportsVision: false } });
  expect(pages).toEqual([undefined, cursor]);
  expect(restored.checkpointAnchorIndex).toBe(1);
  const f = fixture({ initial: withReplay("A", !replay), restored });
  try {
    const running = f.prompt();
    expect(await Promise.race([f.entered.promise.then(() => "tool"), running.then(() => f.events.at(-1))])).toBe("tool");
    f.select("B", 1, withReplay("B", replay));
    expect(f.runtime.steer({ text: steering }, "durable-turn", {
      id: "steering", role: "user", content: steering, steering: true, createdAt,
    }).accepted).toBe(true);
    f.release.resolve(); await running;
    expect(f.requests.map(({ body }) => body.model)).toEqual(["A", "B"]);
    expect(JSON.stringify(f.requests[0].body).includes(retained)).toBe(!replay);
    const messages = f.requests[1].body.messages as { role: string; tool_calls?: { id: string }[]; tool_call_id?: string }[];
    const body = JSON.stringify(messages);
    expect(body.includes(retained)).toBe(replay);
    for (const text of [checkpoint.summary, "Retained user message", "Recent context after checkpoint", "Read notes and finish"]) {
      expect(JSON.stringify(f.requests[0].body.messages).split(text)).toHaveLength(2);
      expect(body.split(text)).toHaveLength(2);
    }
    expect(body).not.toContain("Archived task marker");
    expect(body.split(steering)).toHaveLength(2);
    const calls = messages.flatMap(message => message.tool_calls ?? []);
    expect(calls).toHaveLength(1);
    expect(messages.filter(message => message.role === "tool")).toEqual([
      expect.objectContaining({ tool_call_id: calls[0].id, content: "barrier-result-42" }),
    ]);
    expect(f.tools()).toBe(1);
    expect(f.checkpoints).toHaveLength(0);
  } finally { f.release.resolve(); await f.runtime.dispose(); }
});

it("releases the child model only after worktree teardown outlives the failed parent", async () => {
  const childStarted = barrier(), childWait = barrier(), teardown = barrier(), finishTeardown = barrier();
  let mainRequests = 0;
  const f = fixture({
    subagents: [{ name: "writer", description: "Write a test file", tools: ["Write"], prompt: "Write a file", source: "builtin" }],
    settleWorktree: async () => { teardown.resolve(); await finishTeardown.promise; },
    onRequest: async (body, signal) => {
      if (JSON.stringify(body.messages).includes("Unique writer fixture") && !JSON.stringify(body.tools).includes('"name":"Task"')) {
        childStarted.resolve();
        await childWait.promise;
        signal?.throwIfAborted();
        return sse("A", false);
      }
      mainRequests++;
      if (mainRequests === 1) return sse("A", { name: "Task", args: { agent: "writer", task: "Unique writer fixture" } });
      if (mainRequests === 2) return sse("A", true);
      return new Response('{"error":{"message":"invalid API key"}}', { status: 401 });
    },
  });
  try {
    const running = f.prompt();
    await Promise.race([Promise.all([childStarted.promise, f.entered.promise]), running.then(() => { throw new Error("Missing delegation or Read barrier"); })]);
    f.select("B"); f.release.resolve(); await running;
    childWait.resolve(); await teardown.promise;
    expect(f.events.some(({ event }) => event.type === "error")).toBe(true);
    expect(f.bindings.at(-1)).toEqual(expect.arrayContaining(["provider-A", "provider-B"]));
    const parentRelease = f.bindingTargets.at(-1);
    const disposed = f.runtime.stopSubagents();
    finishTeardown.resolve(); await disposed;
    expect(parentRelease).toEqual({ turnId: "durable-turn", settled: true, childrenPending: true });
    expect(f.bindingTargets.at(-1)).toEqual({ turnId: "durable-turn", settled: true });
    expect(f.bindings.at(-1)).toEqual(["provider-B"]);
  } finally {
    finishTeardown.resolve(); childWait.resolve(); f.release.resolve(); await f.runtime.dispose();
  }
});
