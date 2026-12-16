import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { expect, it, vi } from "vitest";
import { DesktopAgentRuntime } from "../runtime.js";
import { clearTrustedExtensionCache, TrustedExtensionRunner, type TrustedExtensionBridge } from "./runner.js";

const root = fileURLToPath(new URL("../../../../examples/plugins/billion-context/", import.meta.url));
const installed = existsSync(join(root, "node_modules/acp-kernel/package.json"));

// Optional sample dependency, never downloaded by a workspace test. Set the
// flag in the sample verification job to make a missing install fail loudly.
it.runIf(installed || process.env.PI_DESKTOP_TEST_BILLION_CONTEXT === "1")(
  "loads the real ACP kernel, folds a dynamic request, then recovers the original after a restart",
  async () => {
    expect(installed, "Install the locked example dependency before running this integration").toBe(true);
    const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
    const entry = join(root, manifest.contributes.agentExtensions[0]);
    const home = mkdtempSync(join(tmpdir(), "pi-acp-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const history: AgentMessage[] = [
      { role: "user", content: "Examine the fixture", timestamp: 1 },
      {
        role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture",
        content: [{ type: "text", text: `traceAlpha ${"log line\n".repeat(1100)}` }],
        stopReason: "stop", timestamp: 2,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
      { role: "user", content: "Keep this instruction", timestamp: 3 },
      { role: "user", content: "Next task", timestamp: 4 },
    ];
    const persisted = new Map<string, string>();
    const bridge: TrustedExtensionBridge = {
      sessionId: "example", cwd: home,
      getSessionEntries: () => history.map((message, i) => ({
        id: `e${i}`, parentId: i ? `e${i - 1}` : null, message,
      })),
      sessionStorage: () => ({
        get: async key => persisted.has(key) ? JSON.parse(persisted.get(key)!) : undefined,
        set: async (key, value) => { persisted.set(key, JSON.stringify(value)); },
        delete: async key => { persisted.delete(key); },
      }),
      getContextUsage: () => ({ tokens: 3100, contextWindow: 8192, percent: 38 }),
      getModel: () => undefined, setModel: async () => false, getThinkingLevel: () => "off",
      setThinkingLevel() {}, isIdle: () => true, abort() {}, hasPendingMessages: () => false,
      compact() { throw new Error("Must not request native compaction"); },
      getSystemPrompt: () => "base", getActiveTools: () => [], getAllTools: () => [],
      setActiveTools() {}, getSessionName: () => undefined, setSessionName() {}, sendUserMessage() {},
      waitForIdle: async () => {}, newSession: async () => ({ cancelled: true }),
      fork: async () => ({ cancelled: true }), requestUi: async () => { throw new Error("Unexpected UI"); },
      publishCommands() {}, publishDiagnostics() {},
    };
    const create = () => new TrustedExtensionRunner({
      bridge, specs: [{ id: manifest.id, label: manifest.name, root, entry, source: "plugin" }],
    });
    let runner = create();
    const run = async (name: string, args: Record<string, string> = {}) => {
      const tool = runner.getAgentTools().find(item => item.name === name);
      if (!tool) throw new Error(`Missing tool: ${name}`);
      const result = await tool.execute(`call-${name}`, args);
      return result.content.map(part => part.type === "text" ? part.text : "").join("");
    };
    try {
      const [report] = await runner.load();
      expect(report.state, JSON.stringify(runner.getDiagnostics())).toBe("loaded");
      expect(runner.contextStrategyId).toBe("billion-context");
      expect(runner.hasHandlers("context")).toBe(false);
      expect(runner.hasHandlers("session_before_compact")).toBe(false);
      expect(await runner.emitBeforeAgentStart("hello", "base")).toContain("acp_status");
      expect(await runner.transformContext(history)).toEqual(history);
      expect(await run("acp_status")).toContain("m00002");
      const summary = "Verified shipment records and retained the timestamp of the matching entry.";
      expect(await run("compress", { startRef: "m00002", endRef: "m00002", summary })).toContain("b1");
      const live: AgentMessage = { role: "user", content: "A new request", timestamp: 5 };
      const folded = await runner.transformContext([...history, live]);
      expect(JSON.stringify(folded)).toContain(summary);
      expect(JSON.stringify(folded)).not.toContain("traceAlpha");
      expect(folded?.at(-1)).toEqual(live);
      expect(JSON.stringify(history)).toContain("traceAlpha");
      await runner.dispose();
      clearTrustedExtensionCache();
      runner = create();
      await runner.load();
      expect(await runner.transformContext([...history, live])).toEqual(folded);
      expect(await run("search_context", { query: "traceAlpha" })).toContain("b1");
      expect(await run("decompress", { blockId: "b1" })).toContain("b1");
      expect(await runner.transformContext(history)).toEqual(history);
    } finally {
      await runner.dispose();
      clearTrustedExtensionCache();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it.runIf(installed || process.env.PI_DESKTOP_TEST_BILLION_CONTEXT === "1")(
  "folds and restores history through the Desktop tool loop and returns to native tools when disabled",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-acp-loop-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const raw = `traceAlpha ${"recorded sample line\n".repeat(350)}`;
    const summary = "Verified shipment records and retained the timestamp of the matching entry.";
    const calls = [
      { name: "ToolSearch", args: { query: "compress" } },
      { name: "compress", args: { startRef: "m00002", endRef: "m00002", summary } },
      { name: "ToolSearch", args: { query: "decompress" } },
      { name: "decompress", args: { blockId: "b1" } },
    ];
    const requests: Array<{ history: string; tools: string[] }> = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload: { messages: { role: string; content: string }[]; tools: { function: { name: string } }[] } = JSON.parse(body);
      const call = calls[requests.length];
      requests.push({
        history: payload.messages.filter(m => m.role === "assistant").map(m => m.content).join("\n"),
        tools: payload.tools.map(t => t.function.name),
      });
      const delta = call ? { role: "assistant", tool_calls: [{ index: 0, type: "function", id: `call-${requests.length}`,
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { role: "assistant", content: "Ready." };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    let runtime: DesktopAgentRuntime | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback address");
      const store = new Map<string, unknown>();
      const history = ["Check these records", raw, "Next question", "Done."].map((content, i) => ({
        id: `row-${i}`, role: i % 2 ? "assistant" as const : "user" as const, content,
        status: "complete" as const, createdAt: new Date(i + 1).toISOString(),
      }));
      const start = (enabled: boolean) => new DesktopAgentRuntime({
        host: {
          async call<T>(method: string, params?: unknown): Promise<T> {
            if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
            if (method === "session.appendMessage") return undefined as T;
            if (method !== "session.extensionStorage") throw new Error(`Unexpected method: ${method}`);
            const { key, op, value } = params as { key: string; op: string; value?: unknown };
            if (op === "set") store.set(key, structuredClone(value));
            return { value: structuredClone(store.get(key)) } as T;
          },
          onNotification: () => () => {},
        },
        history, sessionId: "acp-loop", projectPath: home, mode: "agent", thinkingLevel: "off",
        provider: { id: "fixture", name: "Fixture", authKind: "none", apiKey: "", modelId: "fixture",
          baseUrl: `http://127.0.0.1:${address.port}/v1`, supportsReasoning: false, supportedThinkingLevels: ["off"] },
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
        trustedExtensions: enabled ? [{ id: "demo.billion-context", label: "ACP", root, entry: join(root, "index.js"), source: "plugin" }] : [],
        onEvent() {},
      });
      runtime = start(true);
      await runtime.loadTrustedExtensions();
      await runtime.prompt("Fold and restore the completed audit.");
      expect(requests).toHaveLength(5);
      expect(requests.map(r => r.history.includes(raw))).toEqual([true, true, false, false, true]);
      expect(requests[2].history).toContain(`[Folded history b1]\n${summary}`);
      expect(requests.some(r => r.tools.includes("new_context"))).toBe(false);
      expect(history[1].content).toBe(raw);
      await runtime.dispose();
      runtime = start(false);
      await runtime.prompt("Resume without ACP.");
      expect(requests.at(-1)?.tools).toContain("new_context");
      expect(requests.at(-1)?.history).toContain(raw);
    } finally {
      await runtime?.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      clearTrustedExtensionCache();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
