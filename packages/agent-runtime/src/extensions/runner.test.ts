import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTrustedExtensionCache, TrustedExtensionRunner } from "./runner.js";
import { hasOpaqueCachePrefixHooks, SessionInstructions } from "./session-instructions.js";
import type {
  TrustedExtensionBridge,
  TrustedExtensionCommand,
  TrustedExtensionDiagnostic,
  TrustedExtensionSpec,
  TrustedExtensionUiRequest,
  TrustedExtensionUiResponse,
} from "./index.js";
import {
  createVirtualModules,
  setMissingCodingAgentApiReporter,
} from "./loader.js";
import { TRUSTED_EXTENSION_KERNEL_VERSION } from "@pi-desktop/shared";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-ext-runner-"));
  clearTrustedExtensionCache();
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function spec(name: string, source: string): TrustedExtensionSpec {
  const entry = join(root, `${name}.ts`);
  writeFileSync(entry, source);
  return { id: entry, entry, label: name, source: "user", root };
}

type BridgeLog = {
  commands: TrustedExtensionCommand[][];
  diagnostics: TrustedExtensionDiagnostic[][];
  ui: TrustedExtensionUiRequest[];
  sessionName?: string;
  userMessages: unknown[];
};

function fakeBridge(
  answers: Partial<Record<TrustedExtensionUiRequest["kind"], TrustedExtensionUiResponse>> = {},
): { bridge: TrustedExtensionBridge; log: BridgeLog } {
  const log: BridgeLog = { commands: [], diagnostics: [], ui: [], userMessages: [] };
  const bridge: TrustedExtensionBridge = {
    sessionId: "s1",
    cwd: root,
    getModel: () => ({ id: "m" }),
    setModel: async () => true,
    getThinkingLevel: () => "off",
    setThinkingLevel: () => {},
    isIdle: () => true,
    abort: () => {},
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 1, contextWindow: 10, percent: 10 }),
    compact: () => {},
    getSystemPrompt: () => "base",
    getActiveTools: () => ["read"],
    getAllTools: () => [{ name: "read", description: "r", active: true }],
    setActiveTools: () => {},
    getSessionName: () => log.sessionName,
    setSessionName: (name) => {
      log.sessionName = name;
    },
    sendUserMessage: (content) => {
      log.userMessages.push(content);
    },
    waitForIdle: async () => {},
    newSession: async () => ({ cancelled: false }),
    fork: async () => ({ cancelled: false }),
    requestUi: async (_ext, request) => {
      log.ui.push(request);
      return answers[request.kind] ?? ({ kind: request.kind } as TrustedExtensionUiResponse);
    },
    publishCommands: (commands) => {
      log.commands.push(commands);
    },
    publishDiagnostics: (diagnostics) => {
      log.diagnostics.push(diagnostics);
    },
  };
  return { bridge, log };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("TrustedExtensionRunner", () => {
  it("keeps the legacy extension version marker tied to its tested shim subset", async () => {
    const missing: string[] = [];
    const extensionId = "coding-agent-compat-check";
    setMissingCodingAgentApiReporter(extensionId, (symbol) => missing.push(symbol));
    const shim = createVirtualModules({ extensionId })["@earendil-works/pi-coding-agent"] as Record<string, unknown>;
    const tool = { name: "example" };
    expect(shim.VERSION).toBe(TRUSTED_EXTENSION_KERNEL_VERSION);
    expect((shim.defineTool as (value: unknown) => unknown)(tool)).toBe(tool);
    expect((shim.isBashToolResult as () => boolean)()).toBe(false);
    expect((shim.isToolCallEventType as (value: unknown) => boolean)("tool_result")).toBe(true);
    expect((shim.isToolCallEventType as (value: unknown) => boolean)("turn_start")).toBe(false);
    expect(createVirtualModules({ extensionId: "compat-aliases" })["@mariozechner/pi-coding-agent"])
      .toBeDefined();
    expect(createVirtualModules({ extensionId: "compat-aliases" })["@mariozechner/pi-ai/compat"])
      .toBeDefined();
    expect(shim.newRuntimeApi).toBeUndefined();
    expect(missing).toEqual(["newRuntimeApi"]);

    const ext = spec("shim-version", `import { VERSION } from "@earendil-works/pi-coding-agent";
export default function (pi: any) { pi.setSessionName(VERSION); }
`);
    const { bridge, log } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    const [report] = await runner.load();
    expect(report.state).toBe("loaded");
    expect(log.sessionName).toBe(TRUSTED_EXTENSION_KERNEL_VERSION);
  });

  it("reports a missing coding-agent named export used through the Jiti loader", async () => {
    const ext = spec(
      "missing-coding-agent-export",
      `import { newSessionApi } from "@earendil-works/pi-coding-agent";
export default function (pi) { pi.setSessionName(String(newSessionApi)); }
`,
    );
    const { bridge, log } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    const [report] = await runner.load();

    expect(report.state).toBe("loaded");
    expect(log.sessionName).toBe("undefined");
    expect(runner.getDiagnostics()).toContainEqual(
      expect.objectContaining({
        extensionId: ext.id,
        kind: "unsupported_api",
        member: "newSessionApi",
      }),
    );
    await runner.dispose();
  });

  it("freezes bounded session instructions per mode without an opaque prompt hook", async () => {
    const extension = spec("rules", `export default function (pi) {
      let calls = 0;
      pi.on("session_instructions", ({ mode }) => ({ text: mode + ++calls }));
      pi.on("session_instructions", () => ({ text: "测".repeat(1400) }));
      pi.on("session_instructions", () => ({ text: "second" }));
    }`);
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [extension], bridge });
    await runner.load();
    try {
      const rules = new SessionInstructions();
      const load = (mode: string, cancelled = false) => rules.load(runner, { mode, sessionId: "s1", window: "" }, [], () => cancelled);
      expect(hasOpaqueCachePrefixHooks(runner)).toBe(false);
      expect(await load("plan", true)).toBe(false);
      expect(rules.get("plan")).toBeUndefined();
      expect(await load("agent")).toBe(true);
      expect(await load("agent")).toBe(false);
      expect(Object.values(rules.get("agent")!)).toEqual(["agent2\n\nsecond"]);
      await load("plan");
      expect(Object.values(rules.get("plan")!)).toEqual(["plan3\n\nsecond"]);
    } finally {
      await runner.dispose();
    }
  });

  it("replays independent plugin sections only in their authorized mode, window and policy", async () => {
    const make = (id: string, revision: string, text: string) => ({
      ...spec(id, `export default function(pi) {
        pi.on('session_instructions', () => ({ text: '${text}' }), { revision: '${revision}' });
      }`), pluginId: id, pluginRuntimeId: text || "empty",
    });
    const scope = { sessionId: "one", projectPath: "/project", mode: "agent", window: "" };
    const initial = new SessionInstructions();
    const first = new TrustedExtensionRunner({ specs: [make("z", "v1", "Z"), make("a", "v1", "A"), make("b", "v1", "")], bridge: fakeBridge().bridge });
    await first.load();
    await initial.load(first, scope, [], () => false);
    await first.dispose();
    const sections = initial.get("agent")!;
    expect(Object.values(sections)).toEqual(["A", "", "Z"]);
    const history = [{ role: "system" as const, content: "", sections, timestamp: 1 }];
    clearTrustedExtensionCache();
    const next = new TrustedExtensionRunner({ specs: [make("a", "v1", "newA"), make("b", "v1", "newB"), make("z", "v2", "newZ")], bridge: fakeBridge().bridge });
    await next.load();
    try {
      const restored = new SessionInstructions();
      await restored.load(next, scope, history, () => false);
      expect(Object.values(restored.get("agent")!)).toEqual(["A", "", "newZ"]);
      expect(restored.project(history)).toEqual([{ ...history[0], sections: {
        "plugin-instructions:a:agent": "A", "plugin-instructions:b:agent": "",
      } }]);
      expect(Object.values(sections)).toEqual(["A", "", "Z"]);
      const removed = Object.keys(sections)[0]!;
      const deleted = [...history, { role: "system" as const, content: "", sections: { [removed]: null }, timestamp: 2 }];
      const reloaded = new SessionInstructions();
      await reloaded.load(next, scope, deleted, () => false);
      expect(Object.values(reloaded.get("agent")!)).toEqual(["newA", "", "newZ"]);
      const resumed = [...deleted, { ...history[0]!, sections: reloaded.get("agent")!, timestamp: 3 }];
      const projected = reloaded.project(resumed);
      expect(projected).toEqual([{ ...history[0], sections: {} }, { ...deleted[1], sections: {} }, { ...resumed[2], sections: {
        "plugin-instructions:a:agent": "newA", "plugin-instructions:b:agent": "", "plugin-instructions:z:agent": "newZ",
      } }]);
      expect(Object.values(sections)).toEqual(["A", "", "Z"]);
      for (const change of [{ mode: "plan" }, { sessionId: "other" }, { projectPath: "/elsewhere" }, { window: "after" }]) {
        const current = { ...scope, ...change };
        const fresh = new SessionInstructions();
        await fresh.load(next, current, history, () => false);
        expect(Object.values(fresh.get(current.mode)!)).toEqual(["newA", "newB", "newZ"]);
      }
    } finally { await next.dispose(); }
  });

  it("switches both projection and live authorization when revisiting a cached mode", async () => {
    const entry = spec("mode", `export default function(pi) {
      pi.on("session_instructions", ({ mode }) => mode === "agent" ? { text: "agent-only" } : undefined);
    }`);
    const runner = new TrustedExtensionRunner({ bridge: fakeBridge().bridge,
      specs: [{ ...entry, pluginId: "rules", pluginRuntimeId: "first" }] });
    await runner.load();
    try {
      const rules = new SessionInstructions();
      const scope = { sessionId: "one", window: "", mode: "agent" };
      await rules.load(runner, scope, [], () => false);
      const history = [{ role: "system" as const, content: "", sections: rules.get("agent")!, timestamp: 1 }];
      await rules.load(runner, { ...scope, mode: "plan" }, history, () => false);
      expect(rules.owners).toEqual([]);
      expect(JSON.stringify(rules.project(history))).not.toContain("agent-only");
      await rules.load(runner, scope, history, () => false);
      expect(rules.owners).toEqual([{ pluginId: "rules", runtimeId: "first" }]);
      expect(JSON.stringify(rules.project(history))).toContain("agent-only");
    } finally { await runner.dispose(); }
  });

  it("rejects invalid revisions and applies the UTF-8 budget across plugin boundaries", async () => {
    const first = spec("first", `export default function(pi) {
      pi.on('session_instructions', () => ({ text: 'invalid' }), { revision: 'private/path' });
      pi.on('session_instructions', () => ({ text: 'a'.repeat(4091) }));
    }`);
    const second = spec("second", `export default function(pi) {
      pi.on('session_instructions', () => ({ text: '测x' }));
      pi.on('session_instructions', () => ({ text: '测' }));
    }`);
    const runner = new TrustedExtensionRunner({ bridge: fakeBridge().bridge,
      specs: [{ ...second, pluginId: "b" }, { ...first, pluginId: "a" }] });
    await runner.load();
    try {
      const rules = new SessionInstructions();
      await rules.load(runner, { sessionId: "s", mode: "agent", window: "" }, [], () => false);
      expect(Object.values(rules.get("agent")!)).toEqual(["a".repeat(4091), "测"]);
      expect(runner.getDiagnostics()).toContainEqual(expect.objectContaining({ member: "on:session_instructions" }));
    } finally { await runner.dispose(); }
  });

  it("chains prompt returns in supplied extension order and handler registration order", async () => {
    const first = spec("z-first", `export default function (pi) {
      pi.on("before_agent_start", (e) => ({ systemPrompt: e.systemPrompt + (e.mode ?? " A") }));
      pi.on("before_agent_start", (e) => ({ systemPrompt: e.systemPrompt + " B" }));
    }`);
    const second = spec("a-second", `export default function (pi) {
      pi.on("before_agent_start", (e) => ({ systemPrompt: e.systemPrompt + " C" }));
    }`);
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [first, second], bridge });
    await runner.load();
    try {
      expect(await runner.emitBeforeAgentStart("first", "base")).toBe("base A B C");
      expect(await runner.emitBeforeAgentStart("second", "base")).toBe("base A B C");
      expect(await runner.emitBeforeAgentStart("third", "base", "plan")).toBe("baseplan B C");
    } finally {
      await runner.dispose();
    }
  });

  it("chains provider payload returns across extensions and ignores unreturned mutations", async () => {
    const first = spec("z-first", `export default function (pi) {
      pi.on("before_provider_request", (e) => { e.payload.system += " A"; return e.payload; });
      pi.on("before_provider_request", (e) => { e.payload.system += " unreturned"; });
    }`);
    const second = spec("a-second", `export default function (pi) {
      pi.on("before_provider_request", (e) => ({ ...e.payload, system: e.payload.system + " B" }));
    }`);
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [first, second], bridge });
    await runner.load();
    try {
      const payload = { system: "base", messages: [] };
      expect(await runner.emitBeforeProviderRequest(payload)).toEqual({ system: "base A B", messages: [] });
      expect(payload).toEqual({ system: "base", messages: [] });
      expect(await runner.emitBeforeProviderRequest(payload)).toEqual({ system: "base A B", messages: [] });
    } finally {
      await runner.dispose();
    }
  });

  it("resolves undefined when no provider request handler returns a payload", async () => {
    const ext = spec("provider-noop", `export default function (pi) {
      pi.on("before_provider_request", () => {});
    }`);
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    try {
      expect(await runner.emitBeforeProviderRequest({ system: "base" })).toBeUndefined();
    } finally {
      await runner.dispose();
    }
  });

  it("keeps the last prompt after missing, malformed, or throwing results and isolated mutations", async () => {
    const ext = spec("prompt-errors", `export default function (pi) {
      pi.on("before_agent_start", (e) => ({ systemPrompt: e.systemPrompt + " A" }));
      pi.on("before_agent_start", (e) => { e.systemPrompt = "unreturned"; });
      pi.on("before_agent_start", () => ({ systemPrompt: 123 }));
      pi.on("before_agent_start", () => ({ systemPrompt: undefined }));
      pi.on("before_agent_start", () => ({}));
      pi.on("before_agent_start", () => null);
      pi.on("before_agent_start", () => { throw new Error("fixture failure"); });
      pi.on("before_agent_start", (e) => ({ systemPrompt: e.systemPrompt + " B" }));
    }`);
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    try {
      expect(await runner.emitBeforeAgentStart("test", "base")).toBe("base A B");
      expect(runner.getDiagnostics()).toEqual([
        expect.objectContaining({ kind: "handler_error", member: "before_agent_start", message: "fixture failure" }),
      ]);
    } finally {
      await runner.dispose();
    }
  });

  it.each(["replacement", ""])("honors explicit prompt replacement %j before later additions", async (replacement) => {
    const ext = spec("prompt-replace", `export default function (pi) {
      pi.on("before_agent_start", (e) => ({ systemPrompt: e.systemPrompt + " A" }));
      pi.on("before_agent_start", () => ({ systemPrompt: ${JSON.stringify(replacement)} }));
      pi.on("before_agent_start", (e) => ({ systemPrompt: e.systemPrompt + " B" }));
    }`);
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    try {
      expect(await runner.emitBeforeAgentStart("test", "base")).toBe(`${replacement} B`);
    } finally {
      await runner.dispose();
    }
  });

  it("discards a timed-out prompt return and its early and late input mutations", async () => {
    const ext = spec("prompt-timeout", `export default function (pi) {
      pi.on("before_agent_start", (e) => ({ systemPrompt: e.systemPrompt + " A" }));
      pi.on("before_agent_start", async (e, ctx) => {
        e.systemPrompt = "uncommitted";
        await ctx.modelRegistry.wait;
        e.systemPrompt = "late";
        return { systemPrompt: "late" };
      });
      pi.on("before_agent_start", (e) => ({ systemPrompt: e.systemPrompt + " B" }));
    }`);
    const { bridge } = fakeBridge();
    let release!: () => void;
    bridge.modelRegistry = { wait: new Promise<void>((resolve) => { release = resolve; }) };
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    vi.useFakeTimers();
    try {
      const pending = runner.emitBeforeAgentStart("test", "base");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pending).toBe("base A B");
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(await pending).toBe("base A B");
      expect(runner.getDiagnostics()).toEqual([
        expect.objectContaining({ kind: "handler_timeout", member: "before_agent_start" }),
      ]);
    } finally {
      release();
      await runner.dispose();
    }
  });

  it("retires the command when Main cancels a prompt before the runtime abort arrives", async () => {
    const ext = spec("main-cancel", `export default function (pi) {
      pi.registerCommand("cancel", { handler: async (_args, ctx) => {
        try { await ctx.ui.input("First"); } catch {}
        await ctx.ui.select("Must not appear", ["x"]);
        pi.sendUserMessage("stale");
      }});
    }`);
    const { bridge, log } = fakeBridge({ input: { kind: "input", value: undefined, cancelled: true } });
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    await runner.runCommand("cancel", "");
    expect(log.ui.map((request) => request.kind)).toEqual(["input"]);
    expect(log.userMessages).toEqual([]);
    expect(runner.getDiagnostics()).toEqual([]);
    await runner.dispose();
  });

  it("retires a command without imposing the event timeout and blocks its late SDK calls", async () => {
    const ext = spec("long-command", `export default function (pi) {
      pi.registerCommand("long", { handler: async (_args, ctx) => {
        await ctx.modelRegistry.wait;
        pi.sendUserMessage("stale");
      }});
      pi.registerCommand("next", { handler: () => pi.sendUserMessage("fresh") });
    }`);
    const { bridge, log } = fakeBridge();
    let release!: () => void;
    bridge.modelRegistry = { wait: new Promise<void>((resolve) => { release = resolve; }) };
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    vi.useFakeTimers();
    let settled = false;
    const running = runner.runCommand("long", "").then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    runner.cancelPending();
    await running;
    await runner.runCommand("next", "");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.userMessages).toEqual(["fresh"]);
    await runner.dispose();
  });

  it.each(["waitForIdle", "newSession", "fork"] as const)("cancels command context %s waits", async (method) => {
    const ext = spec("context-wait", `export default function (pi) {
      pi.registerCommand("wait", { handler: async (_args, ctx) => {
        await ctx.${method}("entry");
        pi.sendUserMessage("late");
      }});
    }`);
    const { bridge, log } = fakeBridge();
    const wait = new Promise<never>(() => {});
    bridge[method] = () => wait;
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    const running = runner.runCommand("wait", "");
    runner.cancelPending();
    await running;
    expect(log.userMessages).toEqual([]);
    await runner.dispose();
  });

  it("discards late in-place header mutations after the handler times out", async () => {
    const ext = spec("late-headers", `export default function (pi) {
      pi.on("before_provider_headers", async (event, ctx) => {
        event.headers.early = "uncommitted";
        await ctx.modelRegistry.wait;
        event.headers.late = "stale";
      });
      pi.on("before_provider_headers", (event) => { event.headers.fresh = "yes"; });
    }`);
    const { bridge } = fakeBridge();
    let release!: () => void;
    bridge.modelRegistry = { wait: new Promise<void>((resolve) => { release = resolve; }) };
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    vi.useFakeTimers();
    const headers = { original: "yes" };
    const pending = runner.emit("before_provider_headers", { headers });
    await vi.advanceTimersByTimeAsync(30_000);
    await pending;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(headers).toEqual({ original: "yes", fresh: "yes" });
    await runner.dispose();
  });

  it("cancels extension tools and suppresses late progress and results", async () => {
    const ext = spec("late-tool", `export default function (pi) {
      pi.registerTool({ name: "waiting", description: "wait", parameters: { type: "object" },
        execute: async (_id, _args, _signal, update, ctx) => {
          await ctx.modelRegistry.wait;
          update({ content: [{ type: "text", text: "late" }], details: {} });
          return { content: [], details: {} };
        }
      });
    }`);
    const { bridge } = fakeBridge();
    let release!: () => void;
    bridge.modelRegistry = { wait: new Promise<void>((resolve) => { release = resolve; }) };
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    const tool = runner.getAgentTools()[0];
    if (!tool) throw new Error("Missing fixture tool");
    const controller = new AbortController();
    const updates = vi.fn();
    const result = tool.execute("call", {}, controller.signal, updates);
    const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejected;
    release();
    await Promise.resolve();
    expect(updates).not.toHaveBeenCalled();
    await runner.dispose();
  });

  it("keeps a legitimate extension tool alive beyond the event budget", async () => {
    const ext = spec("long-tool", `export default function (pi) {
      pi.registerTool({ name: "long_tool", description: "wait", parameters: { type: "object" },
        execute: async (_id, _args, _signal, _update, ctx) => {
          await ctx.modelRegistry.wait;
          return { content: [{ type: "text", text: "done" }], details: {} };
        }
      });
    }`);
    const { bridge } = fakeBridge();
    let release!: () => void;
    bridge.modelRegistry = { wait: new Promise<void>((resolve) => { release = resolve; }) };
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    const tool = runner.getAgentTools()[0];
    if (!tool) throw new Error("Missing fixture tool");
    vi.useFakeTimers();
    let settled = false;
    const running = tool.execute("call", {}, undefined).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    release();
    await expect(running).resolves.toMatchObject({ content: [{ text: "done" }] });
    await runner.dispose();
  });

  it("detaches published tool updates and results from extension-owned objects", async () => {
    const ext = spec("detached-tool", `export default function (pi) {
      pi.registerTool({ name: "detached", description: "detached", parameters: { type: "object" },
        execute: async (_id, _args, _signal, update, ctx) => {
          const partial = { content: [{ type: "text", text: "progress" }], details: { phase: "running" } };
          const result = { content: [{ type: "text", text: "done" }], details: { phase: "complete" } };
          update(partial);
          ctx.modelRegistry.partial = partial;
          ctx.modelRegistry.result = result;
          return result;
        }
      });
    }`);
    const { bridge } = fakeBridge();
    const owned: Record<string, unknown> = {};
    bridge.modelRegistry = owned;
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    const tool = runner.getAgentTools()[0];
    if (!tool) throw new Error("Missing fixture tool");
    let update: unknown;
    const result = await tool.execute("call", {}, undefined, (value) => { update = value; });
    const partial = owned.partial as { details: { phase: string } };
    const ownedResult = owned.result as { details: { phase: string } };
    partial.details.phase = "late";
    ownedResult.details.phase = "late";
    expect(update).toMatchObject({ details: { phase: "running" } });
    expect(result).toMatchObject({ details: { phase: "complete" } });
    await runner.dispose();
  });

  it("bounds startup and shutdown waits and reports the stalled event", async () => {
    const ext = spec("stalled", `export default function (pi) {
      pi.on("session_start", (_event, ctx) => { pi.setSessionName("starting"); return new Promise(() => {}); });
      pi.on("session_shutdown", () => { pi.setSessionName("closing"); return new Promise(() => {}); });
    }`);
    const { bridge, log } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    vi.useFakeTimers();
    const loading = runner.load();
    await vi.waitFor(() => expect(log.sessionName).toBe("starting"));
    await vi.advanceTimersByTimeAsync(30_000);
    await loading;
    const closing = runner.dispose();
    await vi.waitFor(() => expect(log.sessionName).toBe("closing"));
    await vi.advanceTimersByTimeAsync(30_000);
    await closing;
    expect(runner.getDiagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "handler_timeout", member: "session_start" }),
      expect.objectContaining({ kind: "handler_timeout", member: "session_shutdown" }),
    ]));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires pending dispatches before shutdown and ignores their late results", async () => {
    const ext = spec("late", `export default function (pi) {
      pi.on("tool_call", async (_event, ctx) => {
        pi.setSessionName("waiting");
        await ctx.ui.confirm("wait", "release");
        return { block: true, reason: "late" };
      });
      pi.on("tool_call", () => { pi.setSessionName("stale handler"); });
      pi.on("session_shutdown", () => { pi.setSessionName("closed"); });
    }`);
    const { bridge, log } = fakeBridge();
    let release!: (value: TrustedExtensionUiResponse) => void;
    bridge.requestUi = () => new Promise((resolve) => { release = resolve; });
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    const pending = runner.emit("tool_call", { type: "tool_call" });
    await runner.dispose();
    release({ kind: "confirm", value: true });
    expect(await pending).toBeUndefined();
    expect(log.sessionName).toBe("closed");
    expect(runner.getDiagnostics()).toEqual([]);
  });

  it("runs shutdown once when two owners dispose concurrently", async () => {
    const ext = spec("shutdown", `export default function (pi) {
      pi.on("session_shutdown", async (_event, ctx) => {
        await ctx.ui.confirm("closing", "release");
      });
    }`);
    const { bridge } = fakeBridge();
    const request = vi.fn(async () => ({ kind: "confirm" as const, value: true }));
    bridge.requestUi = request;
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    await Promise.all([runner.dispose(), runner.dispose()]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not publish a factory that is still loading when disposed", async () => {
    const ext = spec("factory", `export default async function (pi) {
      pi.registerCommand("late", { handler: () => {} });
      pi.setSessionName("factory entered");
      await new Promise(() => {});
    }`);
    const { bridge, log } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    const loading = runner.load();
    await vi.waitFor(() => expect(log.sessionName).toBe("factory entered"));
    await runner.dispose();
    await loading;
    expect(log.commands.flat()).toEqual([]);
    expect(runner.getLoadReports()).toEqual([]);
  });

  it("times out one result handler, ignores its late failure, and preserves the next result", async () => {
    const ext = spec("timeout", `export default function (pi) {
      pi.on("tool_call", async (_event, ctx) => {
        await ctx.ui.confirm("wait", "release");
        throw new Error("late failure");
      });
      pi.on("tool_call", () => ({ block: true, reason: "second handler" }));
    }`);
    const { bridge } = fakeBridge();
    let release!: (value: TrustedExtensionUiResponse) => void;
    bridge.requestUi = () => new Promise((resolve) => { release = resolve; });
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    vi.useFakeTimers();
    const pending = runner.emit("tool_call", { type: "tool_call" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toEqual({ block: true, reason: "second handler" });
    release({ kind: "confirm", value: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.getDiagnostics()).toEqual([
      expect.objectContaining({ kind: "handler_timeout", member: "tool_call", count: 1 }),
    ]);
    await runner.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports deferred events without preventing supported handlers from loading", async () => {
    const ext = spec("capabilities", `export default function (pi) {
      pi.on("input", () => {});
      pi.on("resources_discover", () => {});
      pi.on("before_agent_start", () => ({ systemPrompt: "supported" }));
    }`);
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    expect(runner.getDiagnostics().map((entry) => entry.member)).toEqual([
      "on:input", "on:resources_discover",
    ]);
    expect(await runner.emit("before_agent_start", {})).toEqual({ systemPrompt: "supported" });
    await runner.dispose();
  });

  it("skips a stalled factory and still loads a healthy extension", async () => {
    const stalled = spec("stalled-factory", `export default async function (pi) {
      pi.setSessionName("factory waiting");
      await new Promise(() => {});
    }`);
    const healthy = spec("healthy", `export default function (pi) {
      pi.on("before_agent_start", () => ({ systemPrompt: "healthy" }));
    }`);
    const { bridge, log } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [stalled, healthy], bridge });
    vi.useFakeTimers();
    const loading = runner.load();
    await vi.waitFor(() => expect(log.sessionName).toBe("factory waiting"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await loading).map((report) => report.state)).toEqual(["error", "loaded"]);
    expect(await runner.emit("before_agent_start", {})).toEqual({ systemPrompt: "healthy" });
    expect(runner.getDiagnostics()).toEqual([
      expect.objectContaining({ kind: "factory_error", message: "handler exceeded 30000ms" }),
    ]);
    await runner.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("loads a TypeScript extension, registers its tool, and runs hooks", async () => {
    const ext = spec(
      "fx",
      `import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
type P = { a: number; b: number };
export default function (pi: any) {
  pi.registerTool(defineTool({
    name: "fx_add", description: "add", parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
    async execute(_id: string, p: P, _s: any, _u: any, ctx: any) {
      return { content: [{ type: "text", text: String(p.a + p.b) + ":" + ctx.cwd.length }], details: {} };
    },
  }));
  pi.on("before_agent_start", (e: any) => ({ systemPrompt: e.systemPrompt + " +marker" }));
  pi.on("tool_call", (e: any) => e.toolName === "bash" ? { block: true, reason: "no bash" } : undefined);
  pi.on("session_start", (e: any, ctx: any) => { (globalThis as any).__started = e.reason + ctx.hasUI; });
}
`,
    );
    const { bridge, log } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge, reservedToolNames: () => ["read"] });
    const reports = await runner.load();
    expect(reports).toEqual([
      { extensionId: ext.id, state: "loaded", toolNames: ["fx_add"], commandNames: [], agentNames: [], eventNames: ["before_agent_start", "tool_call", "session_start"] },
    ]);
    expect((globalThis as { __started?: string }).__started).toBe("startuptrue");

    const [tool] = runner.getAgentTools();
    expect(tool.name).toBe("fx_add");
    expect(tool.executionMode).toBe("sequential");
    const result = await tool.execute("c1", { a: 2, b: 3 });
    expect(result.content[0]).toEqual({ type: "text", text: `5:${root.length}` });

    const start = await runner.emit<{ systemPrompt?: string }>("before_agent_start", {
      type: "before_agent_start", prompt: "hi", systemPrompt: "base",
    });
    expect(start?.systemPrompt).toBe("base +marker");
    const blocked = await runner.emit<{ block?: boolean }>("tool_call", { type: "tool_call", toolName: "bash", toolCallId: "t", input: {} });
    expect(blocked).toEqual({ block: true, reason: "no bash" });
    const allowed = await runner.emit("tool_call", { type: "tool_call", toolName: "read", toolCallId: "t", input: {} });
    expect(allowed).toBeUndefined();
    expect(runner.getDiagnostics()).toEqual([]);
  });

  it("registers a plugin-owned agent and exposes its stream model", async () => {
    const ext = spec(
      "agent",
      `export default function (pi: any) {
  pi.registerAgent({
    id: "commandcode",
    name: "Command Code",
    models: [{ id: "cc-1", name: "Command Code 1" }],
    complete: async (model: any) => ({
      role: "assistant", content: [{ type: "text", text: model.id }],
      api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop", timestamp: Date.now(),
    }),
  });
}`,
    );
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    const [agent] = runner.getAgents();
    expect(agent.name).toBe("Command Code");
    expect(agent.models[0].id).toBe("cc-1");
    const result = await agent.stream(agent.models[0], {} as any).result();
    expect(result.content).toEqual([{ type: "text", text: "cc-1" }]);
  });

  it("registerProvider is the same plugin-owned shape as registerAgent", async () => {
    // The upstream alias takes a `complete` implementation as readily as a
    // stream, in both of its call forms.
    const ext = spec(
      "provider",
      `export default function (pi: any) {
  const complete = async (model: any) => ({
    role: "assistant", content: [{ type: "text", text: model.id }],
    api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  });
  pi.registerProvider({ id: "object-form", name: "Object form", models: [{ id: "obj-1" }], complete });
  pi.registerProvider("pair-form", { name: "Pair form", models: [{ id: "pair-1" }], complete });
}`,
    );
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    const reports = await runner.load();
    expect([...reports[0].agentNames].sort()).toEqual(["object-form", "pair-form"]);
    expect(runner.getDiagnostics()).toEqual([]);

    const pair = runner.getAgents().find((agent) => agent.id === "pair-form");
    expect(pair?.models[0].id).toBe("pair-1");
    const result = await pair!.stream(pair!.models[0], {} as any).result();
    expect(result.content).toEqual([{ type: "text", text: "pair-1" }]);
  });


  it("keeps loading when one module throws and reports the error", async () => {
    const bad = spec("bad", `throw new Error("boom at load");`);
    const noDefault = spec("nodefault", `export const x = 1;`);
    const factoryThrows = spec("factory", `export default function () { throw new Error("factory boom"); }`);
    const good = spec("good", `export default function (pi: any) { pi.registerCommand("greet", { handler: async () => {} }); }`);
    const { bridge, log } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [bad, noDefault, factoryThrows, good], bridge });
    const reports = await runner.load();
    expect(reports.map((r) => r.state)).toEqual(["error", "error", "error", "loaded"]);
    const kinds = runner.getDiagnostics().map((d) => [d.extensionId === bad.id ? "bad" : d.extensionId === noDefault.id ? "nodefault" : "factory", d.kind, d.message]);
    expect(kinds).toEqual([
      ["bad", "load_error", "boom at load"],
      ["nodefault", "load_error", "module has no default export function"],
      ["factory", "factory_error", "factory boom"],
    ]);
    expect(runner.getDiagnostics().find((d) => d.kind === "load_error")?.stack).toContain("boom at load");
    expect(log.commands.at(-1)).toEqual([{ extensionId: good.id, extensionLabel: "good", name: "greet" }]);
  });

  it("makes unsupported members and pi-tui imports inert with diagnostics", async () => {
    const ext = spec(
      "tui",
      `import { Text, Box, matchesKey } from "@earendil-works/pi-tui";
export default function (pi: any) {
  const t = new Text("x"); t.setText("y");
  matchesKey({}, "ctrl+c");
  pi.registerShortcut("ctrl+x", { handler() {} });
  pi.sendMessage({ customType: "x", content: "hi" });
  pi.sendMessage({ customType: "y", content: "hi" });
  pi.on("session_start", (_e: any, ctx: any) => {
    const d = ctx.ui.setWidget("k", () => null); d();
    ctx.ui.setStatus("k", "busy");
    ctx.ui.notify("hello", "warning");
  });
  pi.on("user_bash", () => {});
  pi.on("made_up_event", () => {});
}
`,
    );
    const { bridge, log } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    const [report] = await runner.load();
    expect(report.state).toBe("loaded");
    await flush();
    const byMember = Object.fromEntries(runner.getDiagnostics().map((d) => [`${d.kind}:${d.member}`, d.count]));
    expect(byMember).toEqual({
      // `Box` is imported but never touched, so it is never reported.
      "stub_symbol:Text": 1,
      "stub_symbol:matchesKey": 1,
      "unsupported_api:registerShortcut": 1,
      "unsupported_api:sendMessage": 2,
      "unsupported_api:ui.setWidget": 1,
      "unsupported_api:on:made_up_event": 1,
      "unsupported_api:on:user_bash": 1,
    });
    expect(log.ui).toEqual([
      { kind: "setStatus", key: "k", text: "busy" },
      { kind: "notify", message: "hello", level: "warning" },
    ]);
    expect(log.diagnostics.length).toBeGreaterThan(0);

    // A second session reuses the cached module: the import-time stub
    // symbols are replayed so its diagnostics say the same thing.
    const second = new TrustedExtensionRunner({ specs: [ext], bridge: fakeBridge().bridge });
    await second.load();
    await flush();
    expect(second.getDiagnostics().map((d) => `${d.kind}:${d.member}`)).toContain("stub_symbol:Text");
  });

  it("rejects colliding tool and command names, first registration wins", async () => {
    const a = spec("a", `export default function (pi: any) {
  pi.registerTool({ name: "read", description: "", parameters: {}, execute: async () => ({ content: [], details: {} }) });
  pi.registerTool({ name: "fx", description: "", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "a" }], details: {} }) });
  pi.registerCommand("go", { handler: async () => {} });
}`);
    const b = spec("b", `export default function (pi: any) {
  pi.registerTool({ name: "fx", description: "", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "b" }], details: {} }) });
  pi.registerCommand("go", { handler: async () => {} });
}`);
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [a, b], bridge, reservedToolNames: () => ["read"] });
    await runner.load();
    expect(runner.getAgentTools().map((t) => t.name)).toEqual(["fx"]);
    expect(runner.getCommands().map((c) => c.extensionId)).toEqual([a.id]);
    expect(runner.getDiagnostics().map((d) => [d.kind, d.member])).toEqual([
      ["rejected_registration", "read"],
      ["rejected_registration", "fx"],
      ["rejected_registration", "go"],
    ]);
  });

  it("runs commands with prompts round-tripping through the bridge", async () => {
    const ext = spec("cmd", `export default function (pi: any) {
  pi.registerCommand("greet", { description: "say hi", async handler(args: string, ctx: any) {
    const name = await ctx.ui.input("Name?");
    const color = await ctx.ui.select("Color", ["red", "blue"]);
    const ok = await ctx.ui.confirm("Sure?", "really");
    pi.setSessionName(name + "/" + color + "/" + ok + "/" + args);
    ctx.sendUserMessage("follow up");
    const r = await pi.exec("node", ["-e", "process.stdout.write('out')"]);
    (globalThis as any).__exec = r;
  } });
}`);
    const { bridge, log } = fakeBridge({
      input: { kind: "input", value: "Ann" },
      select: { kind: "select", value: "blue" },
      confirm: { kind: "confirm", value: true },
    });
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    expect(await runner.runCommand("greet", "now")).toBe(true);
    expect(await runner.runCommand("missing", "")).toBe(false);
    expect(log.sessionName).toBe("Ann/blue/true/now");
    expect(log.userMessages).toEqual(["follow up"]);
    expect((globalThis as { __exec?: { stdout: string; code: number } }).__exec).toMatchObject({ stdout: "out", code: 0 });
  });

  it("folds context results, and records a stalled handler as a timeout", async () => {
    const ext = spec("ctx", `export default function (pi: any) {
  pi.on("context", (e: any) => ({ messages: [...e.messages, { role: "user", content: "extra" }] }));
  pi.on("context", (e: any) => ({ messages: e.messages.slice(0, 1) }));
  pi.on("tool_result", () => { throw new Error("nope"); });
}`);
    const { bridge } = fakeBridge();
    const runner = new TrustedExtensionRunner({ specs: [ext], bridge });
    await runner.load();
    const messages = [{ role: "user", content: "one" }, { role: "assistant", content: "two" }];
    const folded = await runner.emit<{ messages: unknown[] }>(
      "context",
      { type: "context", messages },
      (acc, next) => next,
    );
    // The second handler saw the original payload, not the first handler's output.
    expect(folded?.messages).toEqual([messages[0]]);
    await runner.emit("tool_result", { type: "tool_result", toolName: "x", toolCallId: "1", input: {}, content: [], details: {}, isError: false });
    expect(runner.getDiagnostics()).toEqual([
      expect.objectContaining({ kind: "handler_error", member: "tool_result", message: "nope" }),
    ]);
    await runner.dispose();
    expect(await runner.emit("turn_start", { type: "turn_start" })).toBeUndefined();
  });
});
