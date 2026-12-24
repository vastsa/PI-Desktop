import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextCompactionRecord, TrustedExtensionSpec, UiMessage } from "@pi-desktop/shared";
import type { ContextStrategy, ContextStrategyContext } from "@pi-desktop/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdleCacheWarming } from "./idle-cache-warming.js";
import { contextBudgetLimitsFor } from "./context-budget.js";
import { ContextCoordinator } from "./context-coordinator.js";
import { applyContextPlan, contextUnits, validateReplacement } from "./context-plan.js";
import { clearTrustedExtensionCache } from "./extensions/runner.js";
import { HandlerLifecycle } from "./extensions/handler-lifecycle.js";
import { LocalRequestError } from "@earendil-works/pi-ai";
import { DesktopAgentRuntime, type AgentRuntimeOptions } from "./runtime.js";

// Replies carry enough work that a checkpoint makes the context smaller: a
// compaction that does not shrink the context is rejected (#3099).
const history: UiMessage[] = ["first request", "first reply", "second request", "second reply"].map((content, index) => ({
  id: `row-${index}`, role: index % 2 === 0 ? "user" : "assistant", status: "complete",
  content: index % 2 === 0 ? content : `${content} ${"with detailed working notes ".repeat(200)}`,
  createdAt: new Date(1000 * (index + 1)).toISOString(),
}));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  clearTrustedExtensionCache();
});

async function fixture(options: {
  source?: string; tool?: boolean | "new_context"; failStorage?: boolean; retry?: boolean; onSystemWrite?: () => void;
  failCheckpoint?: boolean; revoke?: boolean; onFirstRequest?: () => void;
  history?: UiMessage[]; encryptedReasoning?: string; inputTokens?: (body: string) => number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-strategy-"));
  const entry = join(root, "strategy.ts");
  const requests: string[] = [];
  const writes: unknown[] = [];
  const events: unknown[] = [];
  const runtimes: DesktopAgentRuntime[] = [];
  let checkpoint: ContextCompactionRecord | undefined;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(body);
    if (requests.length === 1) options.onFirstRequest?.();
    if (options.retry && requests.length === 1) {
      response.writeHead(503, { "content-type": "application/json", "retry-after": "0" });
      response.end(JSON.stringify({ error: { message: "temporarily unavailable" } }));
      return;
    }
    if (options.encryptedReasoning) {
      const inputTokens = options.inputTokens?.(body) ?? 100;
      const reasoning = { id: `rs-${requests.length}`, type: "reasoning", summary: [], encrypted_content: options.encryptedReasoning };
      const reply = { id: `m-${requests.length}`, type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Reply.", annotations: [] }] };
      const frames = [
        { type: "response.created", response: { id: "fixture" } },
        { type: "response.output_item.added", output_index: 0, item: { id: reasoning.id, type: "reasoning", summary: [] } },
        { type: "response.output_item.done", output_index: 0, item: reasoning },
        { type: "response.output_item.added", output_index: 1, item: { ...reply, content: [], status: "in_progress" } },
        { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "Reply." },
        { type: "response.output_item.done", output_index: 1, item: reply },
        { type: "response.completed", response: { id: "fixture", status: "completed", output: [reasoning, reply],
          usage: { input_tokens: inputTokens, output_tokens: 10, total_tokens: inputTokens + 10 } } },
      ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""));
      return;
    }
    const tool = options.tool && requests.length === 1;
    const delta = tool ? { role: "assistant", tool_calls: [
      { index: 0, id: "transaction", type: "function", function: { name: options.tool === "new_context" ? options.tool : "missing_tool", arguments: "{}" } },
    ] } : { role: "assistant", content: "Checkpoint fixture." };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    for (const runtime of runtimes) await runtime.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No fixture address");
  if (options.source) writeFileSync(entry, `export default function(pi) { ${options.source} }`);
  const base: AgentRuntimeOptions = {
    host: {
      async call<Result>(method: string, params?: unknown): Promise<Result> {
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as Result;
        if (method === "session.appendMessage" && (params as { message: UiMessage }).message.modelSystem) {
          options.onSystemWrite?.();
        }
        if (method === "contextStrategy.write" && options.failStorage) throw new Error("Storage unavailable");
        if (method === "contextStrategy.validate" && options.revoke) throw new Error("Strategy was revoked");
        if (method === "session.appendCompaction") {
          if (options.failCheckpoint) throw new Error("private storage error");
          checkpoint = (params as { compaction: ContextCompactionRecord }).compaction;
        }
        writes.push({ method, params });
        if (method === "contextStrategy.read") return { revision: "", history: "v1", values: {} } as Result;
        return undefined as Result;
      },
      onNotification: () => () => {},
    },
    sessionId: "fixture", projectPath: root, mode: "agent", thinkingLevel: "off", history: options.history ?? history,
    provider: {
      id: "fixture", name: "Fixture", apiKey: "", authKind: "none", modelId: "fixture",
      baseUrl: `http://127.0.0.1:${address.port}/v1`, supportsReasoning: false, supportedThinkingLevels: ["off"],
    },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    trustedExtensions: options.source ? [{
      id: entry, entry, root, source: "plugin", pluginId: "demo", label: "Demo",
      contextStrategies: [{ id: "notes", apiVersion: 1, name: "Notes" }],
    }] : [],
    onEvent: ({ event }) => events.push(event),
  };
  return {
    requests, writes, events, base, get checkpoint() { return checkpoint; },
    async start(contextStrategy?: string, compaction?: ContextCompactionRecord) {
      const runtime = new DesktopAgentRuntime({ ...base, contextStrategy, compaction });
      runtimes.push(runtime);
      await runtime.loadTrustedExtensions();
      return runtime;
    },
  };
}

it.each([undefined, "codex"])("restores the %s checkpoint shape without changing history", async (strategy) => {
  const run = await fixture();
  const first = await run.start(strategy);
  await first.compactManually();
  await first.dispose();
  expect(run.checkpoint?.retainedTail).toHaveLength(strategy ? 2 : 0);
  const restored = await run.start(strategy, run.checkpoint);
  await restored.prompt("Latest instruction");
  expect(run.requests).toHaveLength(2);
  const wire = run.requests[1]!;
  expect(wire).toContain("Checkpoint fixture.");
  expect(wire).not.toContain("first reply");
  expect(wire.indexOf("Checkpoint fixture.")).toBeLessThan(wire.indexOf("Latest instruction"));
  if (strategy) {
    expect(wire.indexOf("first request")).toBeGreaterThan(-1);
    expect(wire.indexOf("first request")).toBeLessThan(wire.indexOf("second request"));
    expect(wire.indexOf("second request")).toBeLessThan(wire.indexOf("Checkpoint fixture."));
  } else expect(wire).not.toContain("first request");
});

it("restores trusted guidance without rerunning its handler or appending prompt churn", async () => {
  const run = await fixture({ source: `
    pi.on('session_instructions', async (_event, ctx) => {
      const { readFileSync } = await import('node:fs');
      return { text: readFileSync(ctx.cwd + '/rules.txt', 'utf8') };
    });
  ` });
  const file = join(run.base.projectPath!, "rules.txt");
  writeFileSync(file, "frozen-guidance-original");
  const first = await run.start();
  await first.prompt("start");
  await first.dispose();
  expect(run.requests[0]).toContain("frozen-guidance-original");
  writeFileSync(file, "frozen-guidance-changed");
  const systemRows = () => run.writes.flatMap(item => {
    const { method, params } = item as { method: string; params: { message?: UiMessage } };
    return method === "session.appendMessage" && params.message?.modelSystem ? [params.message] : [];
  });
  const rows = systemRows();
  run.base.history = [...history, ...rows];
  const restored = await run.start();
  await restored.prompt("continue");
  expect(run.requests[1]!.match(/frozen-guidance-\w+/g)).toEqual(["frozen-guidance-original"]);
  expect(systemRows()).toEqual(rows);
  await restored.dispose();
  run.base.trustedExtensions = [];
  const revoked = await run.start();
  await revoked.prompt("without the plugin");
  expect(run.requests[2]).not.toContain("frozen-guidance-");
});

it("refreshes a trusted section at a successful checkpoint, not at each turn", async () => {
  const run = await fixture({ source: `let calls = 0;
    pi.on('session_instructions', () => ({ text: 'rule-generation-' + ++calls }));` });
  const runtime = await run.start();
  await runtime.prompt("before checkpoint");
  await runtime.prompt("same window");
  expect(run.requests.at(-1)).toContain("rule-generation-1");
  await runtime.compactManually();
  expect(run.checkpoint).toBeDefined();
  await runtime.prompt("after checkpoint");
  expect(run.requests.at(-1)!.match(/rule-generation-\d+/g)).toEqual(["rule-generation-2"]);
});

const selected = "plugin:demo/notes";
const spec: TrustedExtensionSpec = {
  source: "plugin", id: "entry", pluginId: "demo", label: "Demo", root: "root", entry: "entry",
  contextStrategies: [{ id: "notes", name: "Notes", apiVersion: 1 }],
};
const input = { messages: [{ role: "user", content: "original", timestamp: 1 }], reason: "request" } as const;

function controlledStrategy(strategy: ContextStrategy) {
  const lifecycle = new HandlerLifecycle();
  const writes: unknown[] = [];
  const coordinator = new ContextCoordinator(selected, {
    async call<Result>(method: string, params?: unknown) {
      if (method === "contextStrategy.write") writes.push(params);
      return { history: "original", revision: "", values: {} } as Result;
    },
  }, "fixture", (messages) => ({ tokens: messages.length * 100, contextWindow: 300, inputLimit: 300, hardLimit: 200, autoCompactAt: 180, keepRecentTokens: 60, requestHeadroom: 100 }));
  coordinator.register(spec, strategy, { on: () => {}, registerTool: () => {} });
  const activate = () => coordinator.activate(new Map([[spec.id, true]]), lifecycle);
  const projectRequest = () => coordinator.project({ ...input, messages: [...input.messages] });
  return { coordinator, lifecycle, writes, activate, projectRequest };
}

it("retires a pending activation on disposal without waiting for the handler timeout", async () => {
  let retired = 0;
  const run = controlledStrategy({
    id: "notes", activate: () => new Promise<void>(() => {}),
    project: () => ({ operations: [] }), deactivate() { retired++; },
  });
  const activating = run.activate();
  await run.coordinator.dispose();
  await expect(activating).rejects.toThrow();
  expect(retired).toBe(1);
  await expect(run.projectRequest()).rejects.toThrow(/unavailable/);
});

it("retires a cancelled projection and prevents late writes while keeping the next request usable", async () => {
  let notify!: (context: ContextStrategyContext) => void;
  let resume!: () => void;
  const started = new Promise<ContextStrategyContext>((resolve) => { notify = resolve; });
  const blocked = new Promise<void>((resolve) => { resume = resolve; });
  let pending = true;
  const definition: ContextStrategy = {
    id: "notes",
    async project(_request, context) {
      await context.state.set("count", "1");
      if (pending) {
        notify(context);
        await blocked;
      }
      return { operations: [] };
    },
  };
  const run = controlledStrategy(definition);
  definition.id = "other";
  await run.activate();
  const first = run.projectRequest();
  const context = await started;
  run.lifecycle.cancel();
  await expect(first).rejects.toThrow();
  expect(context.signal.aborted).toBe(true);
  await expect(context.state.set("late", "invalid")).rejects.toThrow();
  pending = false;
  resume();
  await run.projectRequest();
  expect(run.writes).toEqual([expect.objectContaining({ strategyId: "notes", values: { count: "1" } })]);
  await run.coordinator.dispose();
});

it("checks the projected budget before committing state and disposes the active scope once", async () => {
  let retired = 0;
  let lifetime: AbortSignal | undefined;
  const run = controlledStrategy({
    id: "notes",
    activate(scope) { lifetime = scope.signal; scope.setPrompt("a scoped hint"); },
    async project(_request, context) { await context.state.set("bad", "projection"); return { operations: [] }; },
    deactivate() { retired++; },
  });
  await run.activate();
  await expect(run.projectRequest()).rejects.toThrow();
  expect(run.writes).toHaveLength(0);
  await run.coordinator.dispose();
  await run.coordinator.dispose();
  expect(lifetime?.aborted).toBe(true);
  expect(retired).toBe(1);
});

it("discards staged contributions on activation failure and never runs the strategy", async () => {
  let retired = false;
  const run = controlledStrategy({
    id: "notes", activate(scope) { scope.on("context", () => {}); },
    project() { return { operations: [] }; }, deactivate() { retired = true; },
  });
  await expect(run.activate()).rejects.toThrow();
  await expect(run.projectRequest()).rejects.toThrow(/unavailable/);
  expect(retired).toBe(true);
});

it("installs the selected strategy's tools, notifications and request-only prompt together", async () => {
  const run = await fixture({ source: `
    let active = false;
    pi.registerContextStrategy({ id: "notes", activate(scope) {
      scope.setPrompt("STRATEGY-HINT");
      scope.on("session_start", () => { active = true; });
      scope.registerTool({ name: "notes_lookup", label: "Lookup", description: "Look up notes",
        parameters: {type:"object",properties:{}}, async execute() { return {content:[],details:{}}; } });
    }, project() {
      if (!active || !pi.getAllTools().some(tool => tool.name === "notes_lookup")) throw Error("inactive");
      return { operations: [] };
    } });
  ` });
  const runtime = await run.start(selected);
  await runtime.prompt("Keep my task");
  expect(run.requests[0]).toContain("STRATEGY-HINT");
  expect(runtime.getTrustedExtensionReports()[0]?.toolNames).toContain("notes_lookup");
  expect(JSON.stringify(run.writes)).not.toContain("STRATEGY-HINT");
  await runtime.dispose();
  const next = await run.start("pi-desktop");
  await next.prompt("After switching back");
  expect(run.requests[1]).not.toContain("STRATEGY-HINT");
  expect(next.getTrustedExtensionReports()[0]?.toolNames).not.toContain("notes_lookup");
});

const project = `
  let count = 0;
  pi.registerContextStrategy({ id: "notes", project(request) {
    count++;
    const ids = request.entries.filter(entry => entry.removable).map(entry => entry.id);
    return { operations: [{ kind: "summarize", ids, text: "NOTES-" + count + "-" + request.reason }] };
  }});`;

it("projects once per logical request, preserving the current tool transaction and original transcript", async () => {
  const run = await fixture({ source: project, tool: true });
  const runtime = await run.start(selected);
  await runtime.prompt("Latest instruction");
  expect(run.requests).toHaveLength(2);
  expect(run.requests[0]).toContain("NOTES-1-request");
  expect(run.requests[1]).toContain("NOTES-2-request");
  expect(run.requests[1]).toContain('"tool_call_id":"transaction"');
  for (const request of run.requests) {
    expect(request).toContain("Latest instruction");
    expect(request).not.toContain("first request");
  }
  expect(JSON.stringify(run.writes)).not.toContain("NOTES-");
  expect(run.checkpoint).toBeUndefined();
});

it("projects the tool continuation with the newly selected model budget", async () => {
  let select: () => void;
  const run = await fixture({ tool: true, onFirstRequest: () => select(), source: `
    pi.registerContextStrategy({ id: "notes", project(request) {
      const ids = request.entries.filter(entry => entry.removable).map(entry => entry.id);
      return { operations: [{ kind: "summarize", ids, text: "WINDOW-" + request.budget.hardLimit }] };
    }});` });
  const runtime = await run.start(selected);
  const limits = { contextWindow: 64_000, maxTokens: 1_024 };
  select = () => runtime.queueModelSelection({
    turnId: "switch-turn", version: 1, thinkingLevel: "off", fastMode: false,
    provider: { ...run.base.provider, modelId: "next", modelConfig: {
      source: "generic", name: "next", baseUrl: run.base.provider.baseUrl!, ...limits,
      reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } },
  });
  await runtime.prompt("Continue with the selected model", "switch-user", "switch-turn");
  expect(run.requests.map(body => JSON.parse(body).model)).toEqual(["fixture", "next"]);
  const marker = `WINDOW-${contextBudgetLimitsFor(limits).hardLimit}`;
  expect(run.requests[0]).not.toContain(marker);
  expect(run.requests[1]).toContain(marker);
  expect(run.requests[1]).toContain('"tool_call_id":"transaction"');
  expect(run.checkpoint).toBeUndefined();
});

it("reloads a changed strategy implementation even at the same entry path", async () => {
  const run = await fixture({ source: project });
  const runtime = await run.start(selected);
  const config = { ...run.base, contextStrategy: selected };
  const entry = config.trustedExtensions![0]!;
  expect(runtime.firstMismatch(config)).toBeNull();
  expect(runtime.firstMismatch({ ...config, trustedExtensions: [{ ...entry, contextStrategies: [] }] })).toBe("trustedExtensions");
  run.base.trustedExtensions = [{ ...entry, pluginRuntimeId: "reloaded" }];
  expect(runtime.firstMismatch({ ...config, trustedExtensions: run.base.trustedExtensions })).toBe("trustedExtensions");
  await runtime.dispose();
  writeFileSync(entry.entry, `export default function(pi) { ${project.replace("NOTES-", "RELOADED-")} }`);
  const reloaded = await run.start(selected);
  await reloaded.prompt("After plugin reload");
  expect(run.requests[0]).toContain("RELOADED-1-request");
});

it("never remembers a plugin projection for idle cache warming", async () => {
  const remember = vi.spyOn(IdleCacheWarming.prototype, "remember");
  try {
    const run = await fixture({ source: project });
    for (const strategy of [selected, "pi-desktop"]) {
      const runtime = await run.start(strategy);
      runtime.setCacheWarmingEnabled(true);
      runtime.setCacheWarmingForeground(true);
      await runtime.prompt("Warm only native contexts");
      expect(remember.mock.calls.length > 0).toBe(strategy === "pi-desktop");
      await runtime.dispose();
    }
  } finally {
    remember.mockRestore();
  }
});

it("revalidates a read-only projection before sending it", async () => {
  const run = await fixture({ source: project, revoke: true });
  const runtime = await run.start(selected);
  await runtime.prompt("Revoked while projecting").catch((error: unknown) => expect(error).toBeInstanceOf(Error));
  expect(run.requests).toHaveLength(0);
});

it("reuses a projected request across transport retries", async () => {
  const run = await fixture({ source: project, retry: true });
  const runtime = await run.start(selected);
  await runtime.prompt("Retry this");
  expect(run.requests).toHaveLength(2);
  expect(run.requests.every((request) => request.includes("NOTES-1-request"))).toBe(true);
});

it("recounts a shortened prefix instead of charging the retained reply's original usage", async () => {
  const run = await fixture({
    history: history.map((row, index) => {
      if (index === 0) return { ...row, content: "old history ".repeat(40_000) };
      if (index !== 3) return row;
      return { ...row, usage: { inputTokens: 125_000, outputTokens: 10, totalTokens: 125_010 } };
    }),
    source: `pi.registerContextStrategy({id: "notes", project(request) {
      const ids = request.entries.filter(entry => entry.removable).slice(0, 2).map(entry => entry.id);
      return { operations: [{ kind: "omit", ids }] };
    }});`,
  });
  const runtime = await run.start(selected);
  await runtime.prompt("Continue after shortening");
  expect(run.requests).toHaveLength(1);
  expect(run.requests[0]).not.toContain("old history");
  expect(run.requests[0]).toContain("second reply");
  expect(run.requests[0]).toContain("Continue after shortening");
});

it("stops at a failed tool continuation without dispatching a second request", async () => {
  const run = await fixture({ tool: true, source: `
    pi.registerContextStrategy({id: "notes", project(request) {
      if (request.entries.some(entry => entry.kind === "transaction")) throw Error("private failure");
      return { operations: [] };
    }});` });
  const runtime = await run.start(selected);
  await runtime.prompt("Use a tool").catch((error: unknown) => expect(error).toBeInstanceOf(Error));
  expect(run.requests).toHaveLength(1);
  expect(run.checkpoint).toBeUndefined();
  expect(JSON.stringify(run.events)).not.toContain("private failure");
});

it.each([true, false])("sends manual state only with the checkpoint (append failure: %s)", async (failCheckpoint) => {
  const run = await fixture({ failCheckpoint, source: `
    pi.registerContextStrategy({id:"notes", async project(request, context) {
      await context.state.set("note", "cache-only");
      const ids = request.entries.filter(entry => entry.removable).map(entry => entry.id);
      return {operations:[{kind:"summarize",ids,text:"checkpoint summary"}]};
    }});` });
  const runtime = await run.start(selected);
  if (failCheckpoint) {
    await expect(runtime.compactManually()).rejects.toThrow(/save.*checkpoint/i);
    expect(run.checkpoint).toBeUndefined();
    expect(JSON.stringify(run.events)).not.toContain("private storage error");
  } else {
    await runtime.compactManually();
    expect(run.writes).toContainEqual({ method: "session.appendCompaction", params: {
      sessionId: "fixture", compaction: run.checkpoint,
      strategyState: { pluginId: "demo", strategyId: "notes", history: "v1", revision: "", values: { note: "cache-only" } },
    } });
    expect(JSON.stringify(run.checkpoint)).not.toContain("cache-only");
  }
  expect(run.writes).not.toContainEqual(expect.objectContaining({ method: "contextStrategy.write" }));
});

it("rejects an oversized strategy summary without committing it or its staged state (#3099)", async () => {
  const run = await fixture({ source: `
    pi.registerContextStrategy({id:"notes", async project(request, context) {
      await context.state.set("note", "staged");
      const ids = request.entries.filter(entry => entry.removable).map(entry => entry.id);
      return {operations:[{kind:"summarize",ids,text:"strategy notes ".repeat(5000)}]};
    }});` });
  const runtime = await run.start(selected);
  await expect(runtime.compactManually()).rejects.toThrow(/checkpoint size limit/i);
  expect(run.checkpoint).toBeUndefined();
  expect(run.writes).not.toContainEqual(expect.objectContaining({ method: "session.appendCompaction" }));
  expect(run.writes).not.toContainEqual(expect.objectContaining({ method: "contextStrategy.write" }));
});

it("keeps compacting with a strategy after an oversized legacy summary, dropping its oldest paragraphs (#3099)", async () => {
  const run = await fixture({ source: `
    pi.registerContextStrategy({id:"notes", async project(request) {
      const ids = request.entries.filter(entry => entry.removable).map(entry => entry.id);
      return {operations:[{kind:"summarize",ids,text:"newest strategy notes. ".repeat(60)}]};
    }});` });
  // An older build left a summary near the cap, with its file appendix.
  const paragraphs = Array.from({ length: 18 }, (_, i) => `legacy paragraph ${i} ${"y".repeat(1_180)}`);
  const legacy: ContextCompactionRecord = {
    id: "legacy", summary: `${paragraphs.join("\n\n")}\n\n<read-files>\nsrc/a.ts\n</read-files>`,
    throughMessageId: "row-1", firstKeptMessageId: "row-0", retainedTail: [], tokensBefore: 50_000,
    details: { strategy: "summary" }, createdAt: new Date(500).toISOString(),
  };
  const runtime = await run.start(selected, legacy);
  await runtime.compactManually();

  const summary = run.checkpoint?.summary ?? "";
  expect(summary).toContain("newest strategy notes.");
  expect(summary.indexOf("legacy paragraph 17 ")).toBeLessThan(summary.indexOf("newest strategy notes."));
  expect(summary).not.toContain("legacy paragraph 0 ");
  expect(summary).toContain("legacy paragraph 17 ");
  expect(summary).toContain("<read-files>\nsrc/a.ts\n</read-files>");
  expect(run.checkpoint?.details).toMatchObject({ previousSummaryTrimmed: true });
});

it("keeps new_context pending across failed plans until a valid projection succeeds", async () => {
  const run = await fixture({ tool: "new_context", source: `
    let attempts = 0;
    pi.registerContextStrategy({id:"notes", project(request) {
      if (request.reason !== "requested") return {operations:[]};
      if (++attempts === 1) throw Error("temporary failure");
      if (attempts === 2) return {operations:[]};
      const ids = request.entries.filter(entry => entry.removable).map(entry => entry.id);
      return {operations:[{kind:"summarize",ids,text:"request recovered"}]};
    }});` });
  const runtime = await run.start(selected);
  await runtime.prompt("Request new context").catch((error: unknown) => expect(error).toBeInstanceOf(Error));
  expect(run.requests).toHaveLength(1);
  expect(JSON.stringify(run.events)).toContain("CONTEXT_COMPACTION_FAILED");
  expect(run.checkpoint).toBeUndefined();
  await runtime.prompt("Retry").catch((error: unknown) => expect(error).toBeInstanceOf(Error));
  expect(run.requests).toHaveLength(1);
  await runtime.prompt("Retry again");
  expect(run.requests).toHaveLength(2);
  expect(run.requests[1]).toContain("request recovered");
  expect(run.requests[1]).not.toContain("first request");
  await runtime.prompt("Next instruction");
  expect(run.requests).toHaveLength(3);
  expect(run.requests[2]).not.toContain("request recovered");
});

it("a successful manual checkpoint satisfies a previously failed explicit projection", async () => {
  const run = await fixture({ tool: "new_context", source: `
    pi.registerContextStrategy({id:"notes", project(request) {
      if (request.reason !== "manual") return {operations:[]};
      const ids = request.entries.filter(entry => entry.removable).map(entry => entry.id);
      return {operations:[{kind:"summarize",ids,text:"manual recovery"}]};
    }});` });
  const runtime = await run.start(selected);
  await runtime.prompt("Request new context").catch((error: unknown) => expect(error).toBeInstanceOf(Error));
  expect(run.requests).toHaveLength(1);
  expect(JSON.stringify(run.events)).toContain("CONTEXT_COMPACTION_FAILED");
  await runtime.compactManually();
  await runtime.prompt("Next instruction");
  expect(run.requests).toHaveLength(2);
  expect(run.requests[1]).toContain("manual recovery");
});

it("routes explicit extension compaction and manual compaction to the selected strategy", async () => {
  const run = await fixture({ source: `${project} pi.on("before_agent_start", (_, ctx) => { ctx.compact(); });` });
  const runtime = await run.start(selected);
  await runtime.prompt("Current request");
  expect(run.requests[0]).toContain("NOTES-1-requested");
  await runtime.compactManually();
  expect(run.checkpoint?.summary).toContain("NOTES-2-manual");
  expect(run.requests).toHaveLength(1);
});

it("stops during journal persistence without starting a projection or carrying a request into the next turn", async () => {
  let stopping: Promise<void> | undefined;
  const run = await fixture({
    source: `${project} let first = true; pi.on("before_agent_start", (_, ctx) => {
      if (first) { first = false; ctx.compact(); }
    });`,
    onSystemWrite: () => { stopping ??= runtime.abort(); },
  });
  const runtime = await run.start(selected);
  await runtime.prompt("Cancelled instruction").catch((error: unknown) => expect(error).toBeInstanceOf(Error));
  expect(stopping).toBeDefined();
  await stopping;
  expect(run.requests).toHaveLength(0);
  expect(run.writes).not.toContainEqual(expect.objectContaining({ method: "contextStrategy.read" }));
  await runtime.prompt("Next instruction");
  expect(run.requests).toHaveLength(1);
  expect(run.requests[0]).toContain("NOTES-1-request");
  expect(run.requests[0]).not.toContain("NOTES-1-requested");
});

it.each([
  ["missing", ""],
  ["duplicate", project + project.replaceAll("count", "other")],
  ["activation", 'pi.registerContextStrategy({id:"notes", activate() { throw Error("private failure"); }, project() { return {operations:[]}; }});'],
  ["empty requested plan", 'pi.on("before_agent_start", (_, ctx) => ctx.compact()); pi.registerContextStrategy({id:"notes", project() { return {operations:[]}; }});'],
  ["thrown", 'pi.registerContextStrategy({id:"notes", project() { throw Error("private failure"); }});'],
  ["current turn", 'pi.registerContextStrategy({id:"notes", project(request) { return {operations:[{kind:"omit", ids:[request.entries.at(-1).id]}]}; }});'],
  ["storage", 'pi.registerContextStrategy({id:"notes", async project(_, ctx) { await ctx.state.set("k", "value"); return {operations:[]}; }});'],
  ["payload", project + 'pi.on("before_provider_request", () => { const shared = {role:"user",content:"x".repeat(1000000)}; return {messages:[shared,shared]}; });'],
])("stops before provider dispatch on %s failure", async (_label, source) => {
  const run = await fixture({ source, failStorage: true });
  const runtime = await run.start(selected);
  await runtime.prompt("Do not send").catch((error: unknown) => expect(error).toBeInstanceOf(Error));
  expect(run.requests).toHaveLength(0);
  expect(run.checkpoint).toBeUndefined();
  expect(JSON.stringify(run.events)).not.toContain("private failure");
});

it("reports a safe, actionable error for a failing strategy on prompt and manual compression", async () => {
  const run = await fixture({
    source: 'pi.registerContextStrategy({id:"notes", project() { throw Error("private strategy failure"); }});',
  });
  const runtime = await run.start(selected);
  await runtime.prompt("Do not dispatch").catch((error: unknown) => expect(error).toBeInstanceOf(Error));
  expect(JSON.stringify(run.events)).toContain("CONTEXT_COMPACTION_FAILED");
  expect(JSON.stringify(run.events)).toContain("Conversation settings");
  await expect(runtime.compactManually()).rejects.toMatchObject({
    errorCode: "CONTEXT_COMPACTION_FAILED", message: expect.stringContaining("Conversation settings"),
  });
  expect(JSON.stringify(run.events)).not.toContain("private strategy failure");
  expect(run.requests).toHaveLength(0);
  expect(run.checkpoint).toBeUndefined();
});

it("counts repeated references, rejects cycles and cannot split a tool transaction", () => {
  const block = { content: "x".repeat(5000) };
  expect(() => validateReplacement({ messages: [block] }, 1800)).not.toThrow();
  expect(() => validateReplacement({ messages: [block, block] }, 1800)).toThrow();
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  expect(() => validateReplacement({ messages: cyclic }, 1800)).toThrow();
  const messages = [
    { role: "system", content: "protected", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "pair", name: "Read", arguments: {} }], timestamp: 2 },
    { role: "toolResult", content: [], toolCallId: "pair", timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 4 },
    { role: "user", content: "active", timestamp: 5 },
  ] as AgentMessage[];
  const units = contextUnits(messages);
  const omit = (ids: string[]) => applyContextPlan(units, { operations: [{ kind: "omit", ids }] });
  const transaction = units[1]!.view.id;
  expect(omit([transaction]).messages).toEqual([messages[0], messages[3], messages[4]]);
  expect(() => applyContextPlan(units, { operations: [
    { kind: "omit", ids: [units[2]!.view.id] }, { kind: "omit", ids: [transaction] },
  ] })).toThrow();
  for (const invalid of [[transaction, transaction], ["pair"], [units[0]!.view.id], [units.at(-1)!.view.id]]) {
    expect(() => omit(invalid)).toThrow();
  }
  const incomplete = contextUnits([messages[1]!, messages[4]!], true);
  expect(() => applyContextPlan(incomplete, { operations: [
    { kind: "summarize", ids: [incomplete[1]!.view.id], text: "missing result" },
  ] }, true)).toThrow();
});

function useReasoningResponses(base: AgentRuntimeOptions) {
  Object.assign(base, { thinkingLevel: "high" });
  Object.assign(base.provider, {
    apiStyle: "responses", supportsReasoning: true, supportedThinkingLevels: ["off", "high"],
  });
}

const DROP_REASONING = 'payload.input.filter((item) => item.type !== "reasoning")';
it.each([
  ["keeps", "return { ...payload };", 2],
  ["shrinks", "return { ...payload, input: payload.input.slice(-1) };", 2],
  ["grows", 'return replayed ? { ...payload, padding: "x".repeat(2_000_000) } : { ...payload };', 1],
  ["trades ciphertext for text",
    'return replayed ? { ...payload, input: [{ role: "user", content: "x".repeat(1_100_000) }] } : { ...payload };', 1],
  ["trades ciphertext for text across handlers", `return { ...payload, input: ${DROP_REASONING} }; });
    pi.on("before_provider_request", ({ payload }) => {
      return payload.input.length > 2 ? { ...payload, padding: "word ".repeat(220_000) } : { ...payload };`, 1],
])("charges a returned payload only for what the extension adds: %s", async (label, handler, dispatched) => {
  // Replayed ciphertext exceeds the limit when counted as text, but the
  // provider reports a small request: the unchanged payload must be sent.
  const encryptedReasoning = "A".repeat(1_200_000);
  const run = await fixture({
    encryptedReasoning, history: [],
    source: `pi.on("before_provider_request", ({ payload }) => {
      const replayed = payload.input.some((item) => item.type === "reasoning");
      ${handler}
    });`,
  });
  useReasoningResponses(run.base);
  const runtime = await run.start();
  for (const text of ["First", "Second"]) {
    await runtime.prompt(text).catch((error: unknown) => expect(error).toBeInstanceOf(Error));
  }
  expect(run.requests).toHaveLength(dispatched);
  if (label === "keeps") expect(run.requests[1]!.includes(encryptedReasoning)).toBe(true);
  expect(JSON.stringify(run.events).includes("context-validation")).toBe(dispatched === 1);
});

it("does not charge an addition repeated every turn twice", async () => {
  // Provider usage already contains the previous turn's addition.
  const run = await fixture({
    encryptedReasoning: "A".repeat(64), history: [],
    inputTokens: (body) => Math.ceil(body.length / 4),
    source: 'pi.on("before_provider_request", ({ payload }) => ({ ...payload, padding: "word ".repeat(48_000) }));',
  });
  useReasoningResponses(run.base);
  const runtime = await run.start();
  for (const text of ["First", "Second", "Third"]) await runtime.prompt(text);
  expect(run.requests).toHaveLength(3);
  expect(JSON.stringify(run.events)).not.toContain("context-validation");
});

it("dispatches a small edit to long text without spaces", async () => {
  // Unbroken text looks like base64, but it is charged as text on both sides.
  const run = await fixture({
    encryptedReasoning: "A".repeat(64), history: [],
    source: `pi.on("before_provider_request", ({ payload }) => ({ ...payload, input: payload.input.map((item) =>
      item.role !== "user" ? item : { ...item, content: item.content.map((part) =>
        ({ ...part, text: part.text.slice(0, -1) + " " })) }) }));`,
  });
  useReasoningResponses(run.base);
  Object.assign(run.base.provider, { modelConfig: {
    source: "generic", name: "Fixture", baseUrl: run.base.provider.baseUrl, reasoning: true, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_192,
  } });
  const runtime = await run.start();
  await runtime.prompt("x".repeat(200_000));
  expect(run.requests).toHaveLength(1);
  expect(run.requests[0]).toContain(`${"x".repeat(1_000)} "`);
  expect(JSON.stringify(run.events)).not.toContain("context-validation");
});

describe("validateReplacement against the dispatched request", () => {
  const cipher = "gAAAAB".repeat(1_000);
  const image = `data:image/png;base64,${"iVBORw0KGgo".repeat(600)}`;
  const notes = "plain words ".repeat(300);
  const sent = {
    tokens: 1_500,
    payload: { input: [
      { type: "reasoning", encrypted_content: cipher },
      { role: "user", content: [{ type: "input_image", image_url: image }, { type: "input_text", text: notes }] },
    ] },
  };
  const [reasoning, user] = sent.payload.input;
  const check = (input: unknown[]) => () => validateReplacement({ input }, 2_000, sent);
  const text = (value: string) => ({ role: "user", content: [{ type: "input_text", text: value }] });

  it.each([
    ["an unchanged request", [reasoning, user]],
    ["a request without its ciphertext or image", [text(notes)]],
    ["an in-place edit of replayed text", [reasoning, { ...user, content: [
      { type: "input_image", image_url: image }, { type: "input_text", text: notes.replaceAll("plain", "clean") }] }]],
    ["text replaced by shorter text", [reasoning, text("short words ".repeat(100))]],
    ["a small addition", [reasoning, user, text("more words ".repeat(20))]],
  ])("accepts %s", (_label, input) => {
    expect(check(input)).not.toThrow();
  });

  it.each([
    ["ciphertext traded for the same amount of text", [text("x".repeat(cipher.length)), user]],
    ["an image traded for the same amount of text", [reasoning, text(notes), text("word ".repeat(image.length / 5))]],
    ["ciphertext moved into a text field", [text(cipher), user]],
    ["ciphertext repeated", [reasoning, reasoning, user]],
    ["a large addition", [reasoning, user, text("word ".repeat(500))]],
  ])("rejects %s", (_label, input) => {
    expect(check(input)).toThrow(LocalRequestError);
  });

  it("gives no credit for removed message framing", () => {
    // The request estimate never charged roles, ids or JSON punctuation.
    const items = Array.from({ length: 200 }, (_, index) => ({ type: "function_call_output", call_id: `call_${index}`, output: "ok" }));
    expect(() => validateReplacement({ input: [text("word ".repeat(500))] }, 2_000,
      { tokens: 1_500, payload: { input: items } })).toThrow(LocalRequestError);
  });

  const dataUrl = (bytes: string) => `data:image/png;base64,${bytes}`;
  it.each<[string, (bytes: string) => unknown]>([
    ["Responses reasoning", (bytes) => ({ type: "reasoning", encrypted_content: bytes })],
    ["Responses image", (bytes) => ({ type: "input_image", image_url: dataUrl(bytes) })],
    ["Completions image", (bytes) => ({ type: "image_url", image_url: { url: dataUrl(bytes) } })],
    ["Completions encrypted reasoning", (bytes) => ({ type: "reasoning.encrypted", data: bytes })],
    ["Completions signed reasoning", (bytes) => ({ type: "reasoning.text", text: "", signature: bytes })],
    ["Copilot reasoning", (bytes) => ({ role: "assistant", content: "ok", reasoning_opaque: bytes })],
    ["Anthropic image", (bytes) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: bytes } })],
    ["Anthropic signature", (bytes) => ({ type: "thinking", thinking: "ok", signature: bytes })],
    ["Anthropic redacted thinking", (bytes) => ({ type: "redacted_thinking", data: bytes })],
    ["Google image", (bytes) => ({ inlineData: { mimeType: "image/png", data: bytes } })],
    ["Google signature", (bytes) => ({ text: "ok", thoughtSignature: bytes })],
    ["Interactions image", (bytes) => ({ type: "image", mime_type: "image/png", data: bytes })],
    ["Interactions signature", (bytes) => ({ type: "thought", signature: bytes })],
    ["Mistral image", (bytes) => ({ type: "image_url", imageUrl: dataUrl(bytes) })],
    ["Bedrock signature", (bytes) => ({ reasoningContent: { reasoningText: { text: "ok", signature: bytes } } })],
    ["pi-messages thinking signature", (bytes) => ({ type: "thinking", thinking: "ok", thinkingSignature: bytes })],
    ["pi-messages text signature", (bytes) => ({ type: "text", text: "ok", textSignature: bytes })],
  ])("keeps %s free in place but never as payment for text", (_label, block) => {
    const replayed = { tokens: 1_500, payload: { input: [block(cipher)] } };
    const returned = (input: unknown[]) => () => validateReplacement({ input }, 2_000, replayed);
    expect(returned([block(cipher)])).not.toThrow();
    expect(returned([])).not.toThrow();
    expect(returned([text("x".repeat(cipher.length))])).toThrow(LocalRequestError);
    expect(returned([text(cipher)])).toThrow(LocalRequestError);
    expect(returned([block(cipher.replaceAll("g", "h"))])).toThrow(LocalRequestError);
  });

  it.each<[string, (value: string) => unknown]>([
    ["message text", (value) => text(value)],
    ["a plain string message", (value) => ({ role: "user", content: value })],
    ["tool arguments", (value) => ({ type: "function_call", arguments: value })],
    ["tool output", (value) => ({ type: "function_call_output", output: value })],
    ["a link", (value) => ({ type: "image_url", image_url: { url: `https://example.invalid/${value}` } })],
    ["a tool argument named data", (value) => ({ type: "tool_use", input: { data: value } })],
    // The request estimate charges hosted search results as text.
    ["a hosted search result", (value) => ({ type: "web_search_result", encrypted_content: value })],
  ])("credits unbroken %s as the text it was charged as", (_label, block) => {
    const replayed = { tokens: 1_500, payload: { input: [block(cipher)] } };
    const returned = (input: unknown[]) => () => validateReplacement({ input }, 2_000, replayed);
    expect(returned([block(`${cipher.slice(0, -1)} `)])).not.toThrow();
    expect(returned([text("word ".repeat(cipher.length / 5))])).not.toThrow();
    expect(returned([block(cipher), text("word ".repeat(500))])).toThrow(LocalRequestError);
  });
});
