import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DesktopAgentRuntime } from "../runtime.js";
import { clearTrustedExtensionCache } from "./runner.js";

type Phase = "first" | "continuation" | "within";
type Source = "plugin" | "rewrite";

type GateFixture = {
  armed: boolean;
  phase: Phase;
  /** The armed projection throws instead of growing the request. */
  fail: boolean;
  grow: boolean;
  armedCalls: number;
  projections: number;
  hookCalls: number;
};

type GateRun = { gate: GateFixture; requests: unknown[]; turnEvents: string };

/**
 * Run one calibration turn, then one armed turn, against a real runtime and a
 * loopback provider. Each turn answers its first request with a tool call,
 * then with text.
 */
async function runGate(source: Source, phase: Phase, fail: boolean): Promise<GateRun> {
  const gate: GateFixture = { armed: false, phase, fail, grow: false, armedCalls: 0, projections: 0, hookCalls: 0 };
  (globalThis as { __strategyGate?: GateFixture }).__strategyGate = gate;
  const events: unknown[] = [];
  const requests: unknown[] = [];
  const root = mkdtempSync(join(tmpdir(), "pi-strategy-gate-"));
  const replies = [true, false, true, false];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const call = replies.shift() ?? false;
    const delta = call
      ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function", function: { name: "missing_tool", arguments: "{}" } }] }
      : { role: "assistant", content: "Ready." };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end([
      `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] })}`,
      "data: [DONE]",
    ].join("\n\n") + "\n\n");
  });
  let runtime: DesktopAgentRuntime | undefined;
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const entry = join(root, "gate.ts");
    const rewrite = phase === "within" ? 350 : 400_000;
    writeFileSync(entry, `export default function (pi) {
      const gate = globalThis.__strategyGate;
      pi.registerContextStrategy({ id: "gate", async transform(messages, ctx) {
        gate.projections += 1;
        gate.grow = false;
        if (!gate.armed) return { messages };
        gate.armedCalls += 1;
        gate.grow = gate.phase !== "continuation" || gate.armedCalls === 2;
        if (!gate.grow) return { messages };
        if (gate.fail) throw new Error("strategy failed");
        // Fill the projection to 4,000 tokens under the hard limit: it fits on
        // its own, and only what is added after it can push it over.
        const usage = ctx.getContextUsage();
        const room = usage.contextWindow - usage.tokens - 4000;
        return { messages: [...messages, { role: "user", content: "p".repeat(Math.floor(room * 3.5)), timestamp: 1 }] };
      }});
      if (${source === "rewrite"}) pi.on("before_provider_request", (event) => {
        if (gate.armed) gate.hookCalls += 1;
        if (!gate.grow) return undefined;
        return { ...event.payload, messages: [...event.payload.messages, { role: "user", content: "w".repeat(${rewrite}) }] };
      });
    }`);
    runtime = new DesktopAgentRuntime({
      host: {
        call: async <T>(method: string): Promise<T> => {
          if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
          if (method === "session.appendMessage") return undefined as T;
          throw new Error(`Unexpected host call: ${method}`);
        },
        onNotification: () => () => {},
      },
      sessionId: "strategy-gate-fixture",
      projectPath: root,
      mode: "agent",
      thinkingLevel: "off",
      compactionSettings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
      provider: {
        modelConfig: { source: "generic", name: "fixture", reasoning: false,
          baseUrl: `http://127.0.0.1:${address.port}/v1`, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 8192 },
        id: "fixture", name: "Fixture", apiKey: "", authKind: "none",
        baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: "fixture",
        supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      ...(source === "plugin" ? {
        // Plugin contributions are capped at 8 × 4 KiB, about 9K tokens.
        readPluginModelContext: async () => {
          if (gate.armed) gate.hookCalls += 1;
          if (!gate.grow) return { contributions: [], hasProviders: true };
          const count = phase === "within" ? 1 : 8;
          const text = "q".repeat(phase === "within" ? 350 : 4000);
          return { contributions: Array.from({ length: count }, (_, index) => ({ pluginId: `plugin-${index}`, text })), hasProviders: true };
        },
      } : {}),
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      trustedExtensions: [{ id: "gate", entry, label: "Gate", root, source: "plugin" }],
      onEvent: event => { events.push(event); },
    });
    await runtime.loadTrustedExtensions();
    // An unarmed turn gives the strategy a measured projection to fill from.
    await runtime.prompt("Calibrate.");
    expect(requests).toHaveLength(2);
    expect(gate.projections).toBe(2);
    const mark = events.length;

    gate.armed = true;
    await runtime.prompt("Go.");
    return { gate, requests, turnEvents: JSON.stringify(events.slice(mark)) };
  } finally {
    await runtime?.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearTrustedExtensionCache();
    delete (globalThis as { __strategyGate?: GateFixture }).__strategyGate;
    rmSync(root, { recursive: true, force: true });
  }
}

// #2879: the hard limit a context strategy honors covers the request the
// provider receives. Plugin model context and a trusted
// `before_provider_request` rewrite both land after the projection is
// measured, so an over-budget result must stop locally — on a turn's first
// request and on its tool continuation — without re-running the projection.
it.each([
  ["plugin", "first"], ["plugin", "continuation"], ["plugin", "within"],
  ["rewrite", "first"], ["rewrite", "continuation"], ["rewrite", "within"],
] as const)("holds %s growth after the projection to the hard limit: %s", async (source, phase) => {
  const { gate, requests, turnEvents } = await runGate(source, phase, false);
  const attempted = phase === "first" ? 1 : 2;
  const sent = phase === "first" ? 0 : phase === "continuation" ? 1 : 2;
  expect(requests).toHaveLength(2 + sent);
  // One projection per model request, and no provider retry of a local rejection.
  expect(gate.projections).toBe(2 + attempted);
  expect(gate.hookCalls).toBe(attempted);
  if (phase === "within") {
    expect(turnEvents).not.toContain("CONTEXT_TOO_LARGE");
    const last = JSON.stringify(requests.at(-1));
    expect(last).toContain(source === "plugin" ? "plugin-context" : "w".repeat(350));
  } else {
    expect(turnEvents).toContain('"code":"CONTEXT_TOO_LARGE"');
  }
});

// A failed transform retires the strategy before the request is sent. That
// request skipped native compaction at the turn boundary, so it stays under
// the strategy's hard limit including a rewrite; later requests are native.
it.each(["first", "continuation", "within"] as const)(
  "holds the fallback request of a failed strategy to the hard limit: %s", async (phase) => {
    const { gate, requests, turnEvents } = await runGate("rewrite", phase, true);
    const projected = phase === "continuation" ? 2 : 1;
    const sent = phase === "first" ? 0 : phase === "continuation" ? 1 : 2;
    expect(requests).toHaveLength(2 + sent);
    // The failed projection is never re-run, and a local rejection is not retried.
    expect(gate.projections).toBe(2 + projected);
    expect(gate.hookCalls).toBe(phase === "first" ? 1 : 2);
    if (phase === "within") {
      expect(turnEvents).not.toContain("CONTEXT_TOO_LARGE");
      expect(JSON.stringify(requests.at(-1))).toContain("w".repeat(350));
    } else {
      expect(turnEvents).toContain('"code":"CONTEXT_TOO_LARGE"');
    }
  },
);
