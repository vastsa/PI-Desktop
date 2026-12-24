import { createServer, type ServerResponse } from "node:http";
import { expect } from "vitest";
import type {
  AgentEventEnvelope,
  ContextCompactionRecord,
  SubagentDefinition,
  TrustedExtensionSpec,
  UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

/**
 * Shared loopback Chat Completions fixture for Issue #3114 real-runtime tests.
 * Uses the real DesktopAgentRuntime, ContextCoordinator, and SubagentRun; only
 * network I/O and host persistence are simulated at the boundary.
 */

export type Body = Record<string, unknown>;
export type Reply =
  | { kind: "text"; text: string; usage?: number; finish?: "stop" | "length" }
  | { kind: "tools"; calls: Array<{ id: string; name: string; args: Record<string, unknown> }>; usage?: number }
  | { kind: "status"; status: number; message: string }
  | { kind: "hold"; until: Promise<void>; text?: string };

export function isSummaryRequest(body: Body): boolean {
  return JSON.stringify(body.messages).includes("context summarization assistant");
}

export function validSummary(label: string): string {
  return [
    `## Goal\n${label}`,
    "## Constraints & Preferences\n- Preserve active requirements.",
    "## Progress\n### Done\n- [x] Completed prior work.\n### In Progress\n- [ ] Continue active task.\n### Blocked\n(none)",
    "## Key Decisions\n- **Budget separation**: Keep auto-compaction independent of maxTokens.",
    "## Next Steps\n1. Finish verification.",
    "## Critical Context\n- Active files tracked.",
  ].join("\n\n");
}

export function writeReply(response: ServerResponse, reply: Reply, serial: number): void {
  if (reply.kind === "status") {
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: reply.message, type: "invalid_request_error" } }));
    return;
  }
  if (reply.kind === "hold") throw new Error("hold must resolve before write");
  const promptTokens = reply.usage ?? 100;
  const usage = { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 };
  const delta = reply.kind === "tools"
    ? {
        role: "assistant",
        tool_calls: reply.calls.map((call, index) => ({
          index,
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      }
    : { role: "assistant", content: reply.text };
  const finish = reply.kind === "tools" ? "tool_calls" : (reply.finish ?? "stop");
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    `data: ${JSON.stringify({
      id: `r-${serial}`,
      object: "chat.completion.chunk",
      model: "fixture",
      choices: [{ index: 0, delta, finish_reason: finish }],
      usage,
    })}\n\ndata: [DONE]\n\n`,
  );
}

export async function createRuntimeFixture(
  cleanups: Array<() => Promise<void>>,
  options: {
    contextWindow?: number;
    maxTokens?: number;
    limit?: { context?: number; input?: number; output?: number };
    contextStrategy?: string;
    compactionEnabled?: boolean;
    history?: UiMessage[];
    compaction?: ContextCompactionRecord;
    trustedExtensions?: TrustedExtensionSpec[];
    subagents?: SubagentDefinition[];
    subagentProviders?: (baseUrl: string) => Record<string, RuntimeProviderConfig>;
    turn: (index: number, body: Body) => Reply;
    summary?: (index: number, body: Body) => Reply;
    toolResult?: (name: string, args: Record<string, unknown>) => string;
    onPersistCompaction?: (checkpoint: ContextCompactionRecord) => void | Promise<void>;
  },
) {
  const turnBodies: Body[] = [];
  const summaryBodies: Body[] = [];
  const timeline: string[] = [];
  const checkpoints: ContextCompactionRecord[] = [];
  const events: AgentEventEnvelope[] = [];
  const toolExecutions: Array<{ name: string; args: Record<string, unknown> }> = [];

  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as Body;
    const summary = isSummaryRequest(body);
    const list = summary ? summaryBodies : turnBodies;
    list.push(body);
    timeline.push(summary ? "summary" : "turn");
    let reply = summary
      ? (options.summary?.(summaryBodies.length, body) ?? { kind: "text", text: validSummary(`Checkpoint ${summaryBodies.length}`) })
      : options.turn(turnBodies.length, body);
    if (reply.kind === "hold") {
      await reply.until;
      reply = { kind: "text", text: reply.text ?? validSummary("Delayed") };
    }
    if (!response.destroyed) writeReply(response, reply, summaryBodies.length + turnBodies.length);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const contextWindow = options.contextWindow ?? 272_000;
  const maxTokens = options.maxTokens ?? 105_000;
  const provider: RuntimeProviderConfig = {
    id: "fixture-provider",
    name: "Fixture",
    baseUrl,
    modelId: "fixture-272k",
    apiKey: "fixture-key",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
    modelConfig: {
      source: "generic",
      name: "Fixture model",
      baseUrl,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow,
      maxTokens,
      ...(options.limit ? { limit: options.limit } : {}),
    },
  };
  let turnSeq = 0;
  const runtime = new DesktopAgentRuntime({
    sessionId: "budget-3114-session",
    mode: "agent",
    provider,
    thinkingLevel: "off",
    ...(options.contextStrategy ? { contextStrategy: options.contextStrategy } : {}),
    ...(options.compactionEnabled !== undefined
      ? { compactionSettings: { enabled: options.compactionEnabled, reserveTokens: 16_384, keepRecentTokens: 8_000 } }
      : {}),
    ...(options.history ? { history: options.history } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
    ...(options.trustedExtensions ? { trustedExtensions: options.trustedExtensions } : {}),
    ...(options.subagents ? { subagents: options.subagents } : {}),
    ...(options.subagentProviders ? { subagentProviders: options.subagentProviders(baseUrl) } : {}),
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: {
      call: async <T>(method: string, params?: unknown): Promise<T> => {
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
        if (method === "contextStrategy.read") return { revision: "", history: "v1", values: {} } as T;
        if (method === "contextStrategy.validate" || method === "contextStrategy.write") return undefined as T;
        if (method === "session.appendCompaction") {
          const checkpoint = (params as { compaction: ContextCompactionRecord }).compaction;
          timeline.push("checkpoint");
          checkpoints.push(checkpoint);
          await options.onPersistCompaction?.(checkpoint);
          return { ok: true } as T;
        }
        if (method === "tools.execute") {
          const call = params as { toolName?: string; tool?: string; name?: string; args?: Record<string, unknown> };
          const toolName = call.toolName ?? call.tool ?? call.name ?? "unknown";
          const toolArgs = call.args ?? {};
          toolExecutions.push({ name: toolName, args: toolArgs });
          timeline.push(`tool:${toolName}`);
          const content = options.toolResult?.(toolName, toolArgs) ?? `Output for ${toolName}`;
          return { ok: true, content } as T;
        }
        if (method === "session.appendMessage") return undefined as T;
        throw new Error(`Unexpected host call: ${method}`);
      },
      onNotification: () => () => {},
    },
    onEvent: (envelope) => events.push(envelope),
  });
  cleanups.push(async () => { await runtime.dispose(); });
  return {
    runtime,
    provider,
    baseUrl,
    turnBodies,
    summaryBodies,
    timeline,
    checkpoints,
    events,
    toolExecutions,
    prompt: (text: string) => runtime.prompt(text, `u-${++turnSeq}`, `t-${turnSeq}`),
    errors: () => events.flatMap(({ event }) => (event.type === "error" ? [event.error] : [])),
  };
}

/**
 * Construct a restored history whose anchored prospective runtime budget before
 * `nextPrompt` equals `targetTokens` to the exact integer token.
 */
export function historyWithAnchor(anchorTotal: number): UiMessage[] {
  const createdAt = "2026-12-01T00:00:00.000Z";
  return [
    { id: "hist-u-1", role: "user", content: "Prior analysis task.", createdAt, status: "complete" },
    {
      id: "hist-a-1",
      role: "assistant",
      content: `Prior detailed analysis. ${"context detail ".repeat(80)}`,
      createdAt,
      status: "complete",
      usage: {
        inputTokens: anchorTotal - 10,
        outputTokens: 10,
        totalTokens: anchorTotal,
      },
    },
  ];
}

/**
 * Calibrate `anchorTotal` using the runtime's own prospective budget estimator so
 * the upcoming request hits `targetTokens` to the exact single integer token.
 */
export async function createExactBudgetRuntime(
  cleanups: Array<() => Promise<void>>,
  options: {
    targetTokens: number;
    nextPrompt: string;
    contextWindow?: number;
    maxTokens?: number;
    contextStrategy?: string;
    compactionEnabled?: boolean;
    turn: (index: number, body: Body) => Reply;
  },
) {
  const probeAnchor = 100_000;
  const probe = await createRuntimeFixture(cleanups, {
    contextWindow: options.contextWindow,
    maxTokens: options.maxTokens,
    contextStrategy: options.contextStrategy,
    compactionEnabled: options.compactionEnabled,
    history: historyWithAnchor(probeAnchor),
    turn: options.turn,
  });
  const inner = probe.runtime as unknown as {
    currentModelBinding: () => unknown;
    prospectiveModelContext: (binding: unknown, additional: unknown[]) => { messages: unknown[]; tools: unknown[] };
    contextBudget: (messages: unknown[], model: unknown, tools: unknown[]) => { tokens: number };
  };
  const binding = inner.currentModelBinding() as { model: unknown };
  const incoming = [{ role: "user", content: options.nextPrompt, timestamp: Date.now() }];
  const prospective = inner.prospectiveModelContext(binding, incoming);
  const measured = inner.contextBudget(prospective.messages, binding.model, prospective.tools).tokens;
  const trailingDelta = measured - probeAnchor;
  await probe.runtime.dispose();

  const exactAnchor = Math.max(10, options.targetTokens - trailingDelta);
  const fixture = await createRuntimeFixture(cleanups, {
    contextWindow: options.contextWindow,
    maxTokens: options.maxTokens,
    contextStrategy: options.contextStrategy,
    compactionEnabled: options.compactionEnabled,
    history: historyWithAnchor(exactAnchor),
    turn: options.turn,
  });
  // Sanity check: prospective runtime budget matches targetTokens to the exact integer.
  const checkInner = fixture.runtime as unknown as typeof inner;
  const checkBinding = checkInner.currentModelBinding() as { model: unknown };
  const checkProspective = checkInner.prospectiveModelContext(checkBinding, incoming);
  const actual = checkInner.contextBudget(checkProspective.messages, checkBinding.model, checkProspective.tools).tokens;
  expect(actual).toBe(options.targetTokens);
  return fixture;
}
