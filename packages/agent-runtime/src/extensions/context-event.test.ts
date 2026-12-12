import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DesktopAgentRuntime } from "../runtime.js";
import { clearTrustedExtensionCache } from "./runner.js";

const MARKER = "CTX-MARKER";

// Spec 16 §6, issue #1838: `context` fires before every provider request of a
// run, the first one included, and its replacement shapes only that request.
it.each(["hook", "strategy", "expand", "failure"])("projects each request once without persisting the replacement: %s", async (mode) => {
  const strategy = mode !== "hook";
  const large = "RAW-HISTORY ".repeat(32000);
  const events: unknown[] = [];
  const storageCalls: unknown[] = [];
  const root = mkdtempSync(join(tmpdir(), "pi-context-event-"));
  const requests: Array<{ messages: unknown[] }> = [];
  // The first request answers with a tool call, so run 1 also has a follow-up
  // request after the tool result; every later request answers with text.
  const replies = [true, false, false];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const call = replies.shift() ?? false;
    const delta = call
      ? { role: "assistant", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "missing_tool", arguments: "{}" } }] }
      : { role: "assistant", content: "Ready." };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end([
      `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] })}`,
      "data: [DONE]",
    ].join("\n\n") + "\n\n");
  });
  const persisted: unknown[] = [];
  let runtime: DesktopAgentRuntime | undefined;
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const entry = join(root, "context.ts");
    writeFileSync(entry, `export default function (pi) {
      globalThis.__contextEventCalls = 0;
      if (${strategy}) {
        pi.registerContextStrategy({ id: "test", async transform(messages, ctx) {
          globalThis.__contextEventCalls += 1;
          if ("${mode}" === "failure") throw Error("fixture");
          if ("${mode}" === "expand") return { messages: [...messages, { role: "user", content: "x".repeat(400000), timestamp: 1 }] };
          const entry = ctx.sessionManager.getEntry("history");
          if (!entry || !JSON.stringify(entry.message).includes("RAW-HISTORY")) throw Error("missing raw history");
          await ctx.sessionStorage.set("owner", ctx.sessionManager.getSessionId());
          return { messages: messages.map(message => message.role === "assistant" && JSON.stringify(message.content).includes("RAW-HISTORY")
            ? { ...message, content: [{ type: "text", text: "${MARKER}" }] } : message) };
        }});
        pi.registerCommand("usage", { handler: async (_, ctx) => {
          await ctx.sessionStorage.set("usage", ctx.getContextUsage());
        }});
        return;
      }
      pi.on("context", (event) => {
        globalThis.__contextEventCalls += 1;
        return { messages: [...event.messages, { role: "user", content: "${MARKER}", timestamp: 0 }] };
      });
    }`);
    runtime = new DesktopAgentRuntime({
      host: {
        call: async <T>(method: string, params?: unknown): Promise<T> => {
          if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
          if (method === "session.extensionStorage") {
            storageCalls.push(params);
            return {} as T;
          }
          if (method === "session.appendMessage") {
            persisted.push((params as { message: unknown }).message);
            return undefined as T;
          }
          throw new Error(`Unexpected host call: ${method}`);
        },
        onNotification: () => () => {},
      },
      sessionId: "context-event-fixture",
      projectPath: root,
      mode: "agent",
      thinkingLevel: "off",
      history: mode === "strategy" ? [
        { id: "initial", role: "user", content: "Earlier question", createdAt: new Date(1).toISOString(), status: "complete" },
        { id: "history", role: "assistant", content: large, createdAt: new Date(2).toISOString(), status: "complete",
          usage: { inputTokens: 91000, outputTokens: 100, totalTokens: 91100 } },
      ] : [],
      compactionSettings: { enabled: strategy, reserveTokens: 0, keepRecentTokens: 0 },
      provider: {
        modelConfig: { source: "generic", name: "fixture", reasoning: false,
          baseUrl: `http://127.0.0.1:${address.port}/v1`, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 8192 },
        id: "fixture", name: "Fixture", apiKey: "", authKind: "none",
        baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: "fixture",
        supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      trustedExtensions: [{ id: "context", entry, label: "Context", root, source: "plugin" }],
      onEvent: event => { events.push(event); },
    });
    await runtime.loadTrustedExtensions();
    await runtime.prompt("First turn.");
    if (mode === "expand") {
      expect(requests).toHaveLength(0);
      expect(JSON.stringify(events)).toContain("CONTEXT_TOO_LARGE");
      return;
    }
    await runtime.prompt("Second turn.");
    if (mode === "failure") {
      expect(requests).toHaveLength(3);
      expect(JSON.stringify(requests.at(-1))).toContain("new_context");
      expect((globalThis as { __contextEventCalls?: number }).__contextEventCalls).toBe(1);
      return;
    }
    if (mode === "strategy") {
      expect(JSON.stringify(requests).match(/new_context|context_budget|RAW-HISTORY/)?.[0]).toBeUndefined();
      await runtime.runTrustedExtensionCommand("usage", "");
      expect(storageCalls).toHaveLength(4);
      expect(storageCalls.at(-1)).toMatchObject({ sessionId: "context-event-fixture", extensionId: "context", key: "usage",
        value: { autoCompactAt: null, tokens: expect.any(Number), contextWindow: 47616 } });
      expect((storageCalls.at(-1) as { value: { tokens: number } }).value.tokens).toBeLessThan(47616);
    }

    // Run 1: first request (tool call) + follow-up after the tool result. Run 2: first request.
    expect(requests).toHaveLength(3);
    expect((globalThis as { __contextEventCalls?: number }).__contextEventCalls).toBe(3);
    for (const request of requests) {
      expect(JSON.stringify(request.messages).split(MARKER)).toHaveLength(2);
    }
    expect(JSON.stringify(requests[1]?.messages)).toContain('"tool_call_id":"call-1"');
    expect(persisted.length).toBeGreaterThan(0);
    expect(JSON.stringify(persisted)).not.toContain(MARKER);
  } finally {
    await runtime?.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearTrustedExtensionCache();
    delete (globalThis as { __contextEventCalls?: number }).__contextEventCalls;
    rmSync(root, { recursive: true, force: true });
  }
});
