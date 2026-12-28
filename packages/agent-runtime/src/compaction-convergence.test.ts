import { createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEventEnvelope, ContextCompactionRecord, UiMessage } from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { estimateSummaryTokens } from "./compaction-summary-budget.js";
import { automaticCompactionThresholdFor, contextBudgetLimitsFor } from "./context-budget.js";

/**
 * Issue #3099 user path: a real runtime and agent loop against a loopback
 * Chat Completions server. Only the network and Host I/O are faked.
 *
 * Window 100 000 / max output 8 192 → hardLimit 95 000, PI-Desktop automatic
 * threshold 84 000, summary cap 4 750 tokens, file appendix cap 593 tokens.
 */

type Body = Record<string, unknown>;
type Reply =
  | { kind: "text"; text: string; usage?: number; finish?: "stop" | "length"; reasoning?: string }
  | { kind: "tool"; path: string; usage?: number }
  | { kind: "status"; status: number; message: string }
  | { kind: "hold"; until: Promise<void> };

const HIGH_USAGE = 86_000;
const AUTO_THRESHOLD = 84_000;
const SUMMARY_CAP = 4_750;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function isSummary(body: Body): boolean {
  return JSON.stringify(body.messages).includes("context summarization assistant");
}

function summaryPrompt(body: Body): string {
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  return JSON.stringify(messages.at(-1)?.content ?? "");
}

function write(response: ServerResponse, reply: Reply, serial: number): void {
  if (reply.kind === "status") {
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: reply.message, type: "invalid_request_error" } }));
    return;
  }
  if (reply.kind === "hold") throw new Error("hold is resolved by the server");
  const usage = { prompt_tokens: reply.usage ?? 100, completion_tokens: 10, total_tokens: (reply.usage ?? 100) + 10 };
  const delta = reply.kind === "tool"
    ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${serial}`, type: "function",
        function: { name: "Read", arguments: JSON.stringify({ path: reply.path }) } }] }
    : { role: "assistant", content: reply.text, ...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}) };
  const finish = reply.kind === "tool" ? "tool_calls" : reply.finish ?? "stop";
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({ id: `r-${serial}`, object: "chat.completion.chunk", model: "fixture",
    choices: [{ index: 0, delta, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`);
}

function summaryText(label: string, filler = 40): string {
  return [
    `## Goal\n${label}`,
    "## Constraints & Preferences\n- Keep the public API stable.",
    `## Progress\n### Done\n- [x] ${"Investigated the compaction path. ".repeat(filler)}\n### In Progress\n- [ ] Continue\n### Blocked\n(none)`,
    "## Key Decisions\n(none)",
    "## Next Steps\n1. Continue the task.",
    "## Critical Context\n(none)",
  ].join("\n\n");
}

async function fixture(options: {
  turn: (index: number, body: Body) => Reply;
  summary?: (index: number, body: Body) => Reply;
  reasoning?: boolean;
  thinkingLevel?: "off" | "high";
  history?: UiMessage[];
  compaction?: ContextCompactionRecord;
  contextWindow?: number;
  maxTokens?: number;
  contextStrategy?: string;
  retryPaymentRequired?: boolean;
}) {
  const turnBodies: Body[] = [];
  const summaryBodies: Body[] = [];
  const timeline: string[] = [];
  const checkpoints: ContextCompactionRecord[] = [];
  const events: AgentEventEnvelope[] = [];
  const diagnostics: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as Body;
    const summary = isSummary(body);
    const list = summary ? summaryBodies : turnBodies;
    list.push(body);
    timeline.push(summary ? "summary" : "turn");
    let reply = summary
      ? (options.summary?.(summaryBodies.length, body) ?? { kind: "text", text: summaryText(`summary ${summaryBodies.length}`) })
      : options.turn(turnBodies.length, body);
    if (reply.kind === "hold") {
      await reply.until;
      reply = { kind: "text", text: summaryText("late") };
    }
    if (!response.destroyed) write(response, reply, summaryBodies.length + turnBodies.length);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const reasoning = options.reasoning ?? false;
  const provider: RuntimeProviderConfig = {
    id: "fixture", name: "Fixture", baseUrl, modelId: "fixture-model", apiKey: "fixture-only",
    supportsReasoning: reasoning, supportedThinkingLevels: reasoning ? ["off", "low", "high"] : ["off"],
    modelConfig: {
      source: "generic", name: "Fixture model", baseUrl, reasoning, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: options.contextWindow ?? 100_000, maxTokens: options.maxTokens ?? 8_192,
    },
  };
  const runtimeOptions: ConstructorParameters<typeof DesktopAgentRuntime>[0] = {
    sessionId: "convergence", mode: "agent", provider, history: options.history ?? [],
    thinkingLevel: options.thinkingLevel ?? "off",
    ...(options.retryPaymentRequired ? {
      infiniteProviderRetry: true, providerRetryRules: [{ providerId: provider.id, statusCode: 402 }],
    } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
    ...(options.contextStrategy ? { contextStrategy: options.contextStrategy } : {}),
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: {
      call: async <T>(method: string, params?: unknown): Promise<T> => {
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
        if (method === "backgroundJobs.capabilities") return { version: 1, supported: false } as T;
        if (method === "session.appendCompaction") {
          timeline.push("checkpoint");
          checkpoints.push((params as { compaction: ContextCompactionRecord }).compaction);
          return undefined as T;
        }
        if (method === "tools.execute") {
          timeline.push("tool");
          return { ok: true, content: [{ type: "text", text: "Fixture file contents." }] } as T;
        }
        if (method === "session.appendMessage") return undefined as T;
        throw new Error(`Unexpected host method: ${method}`);
      },
      onNotification: () => () => {},
    },
    onEvent: (event) => events.push(event),
    onDiagnostic: (diagnostic) => diagnostics.push({ kind: diagnostic.kind, data: diagnostic.data as Record<string, unknown> }),
  };
  const runtime = new DesktopAgentRuntime(runtimeOptions);
  cleanups.push(async () => { await runtime.dispose(); });
  let turns = 0;
  const failures = () => events.flatMap(({ event }) =>
    event.type === "compaction_end" && !event.ok ? [event.error?.message ?? ""] : []);
  const errors = () => events.flatMap(({ event }) => event.type === "error" ? [event.error] : []);
  return {
    runtime, turnBodies, summaryBodies, timeline, checkpoints, events, diagnostics, failures, errors, runtimeOptions,
    prompt: (text: string) => { turns += 1; return runtime.prompt(text, `user-${turns}`, `turn-${turns}`); },
  };
}

/** A tool round per request until `rounds`, each reporting usage over the threshold, then a final answer. */
function toolLoop(rounds: number) {
  return (index: number): Reply => index <= rounds
    ? { kind: "tool", path: `src/round-${index}.ts`, usage: HIGH_USAGE }
    : { kind: "text", text: "Done." };
}

describe("compaction convergence across generations (#3099)", () => {
  it("recovers only the automatic summary after a completed tool and saves one checkpoint", async () => {
    const f = await fixture({
      retryPaymentRequired: true,
      turn: toolLoop(1),
      summary: index => index === 1
        ? { kind: "status", status: 402, message: "payment required" }
        : { kind: "text", text: summaryText("recovered") },
    });
    await f.prompt("Finish the read.");
    expect(f.timeline).toEqual(["turn", "tool", "summary", "summary", "checkpoint", "turn"]);
    expect(summaryPrompt(f.summaryBodies[1]!)).toBe(summaryPrompt(f.summaryBodies[0]!));
    expect(f.checkpoints[0]!.summary).toContain("recovered");
    expect(f.errors()).toEqual([]);
    expect(f.events.some(({ event }) => event.type === "status" && event.status.activity?.phase === "retrying"
      && event.status.activity.error?.providerStatus === 402)).toBe(true);
  });

  it("does not apply automatic payment recovery to manual compaction", async () => {
    const f = await fixture({
      retryPaymentRequired: true,
      turn: toolLoop(0),
      summary: index => index === 1
        ? { kind: "status", status: 402, message: "payment required" }
        : { kind: "text", text: summaryText("unexpected") },
    });
    await f.prompt("Read this.");
    await expect(f.runtime.compactManually()).rejects.toThrow(/compaction failed/);
    expect(f.timeline).toEqual(["turn", "summary"]);
  });

  it("compacts several times in one long turn, each checkpoint bounded and smaller than the context it replaced", async () => {
    const f = await fixture({ turn: toolLoop(3) });
    await f.prompt("Work through the rounds.");

    expect(f.errors()).toEqual([]);
    expect(f.timeline.filter((step) => step === "checkpoint")).toHaveLength(3);
    for (const body of f.summaryBodies) {
      const limit = Number(body.max_completion_tokens ?? body.max_tokens);
      expect(limit).toBeGreaterThan(0);
      expect(limit).toBeLessThanOrEqual(SUMMARY_CAP);
    }
    for (const checkpoint of f.checkpoints) {
      expect(estimateSummaryTokens(checkpoint.summary)).toBeLessThanOrEqual(SUMMARY_CAP);
      const details = checkpoint.details as { contextTokens: number };
      expect(details.contextTokens).toBeLessThan(AUTO_THRESHOLD);
    }
    // Generations 2 and 3 rewrite from the previous body: no wrapper, no old appendix.
    for (const body of f.summaryBodies.slice(1)) {
      const prompt = summaryPrompt(body);
      expect(prompt).toContain("<previous-summary>");
      expect(prompt).toContain("Rewrite it from scratch");
      expect(prompt).not.toContain("PRESERVE all existing information");
      const previous = prompt.slice(prompt.indexOf("<previous-summary>"), prompt.indexOf("</previous-summary>"));
      expect(previous).not.toContain("<read-files>");
    }
    // The file lists stay complete in structured details.
    const last = f.checkpoints.at(-1)!.details as { readFiles: string[]; generation: number };
    expect(last.readFiles).toEqual(["src/round-1.ts", "src/round-2.ts", "src/round-3.ts"]);
    expect(last.generation).toBe(3);
  });

  it("asks once more when the summary is cut off at the output limit, then installs the corrected one", async () => {
    const f = await fixture({
      turn: toolLoop(1),
      summary: (index) => index === 1
        ? { kind: "text", text: "## Goal\nHalf a summ", finish: "length" }
        : { kind: "text", text: summaryText("corrected") },
    });
    await f.prompt("Go.");

    expect(f.summaryBodies).toHaveLength(2);
    expect(summaryPrompt(f.summaryBodies[1]!)).toContain("rejected because it was cut off at the output limit");
    expect(f.checkpoints).toHaveLength(1);
    expect(f.checkpoints[0]!.summary).toContain("corrected");
    expect(f.checkpoints[0]!.summary).not.toContain("Half a summ");
    expect(f.errors()).toEqual([]);
  });

  it("fails without moving the boundary when the corrected summary is still unusable", async () => {
    const f = await fixture({
      turn: toolLoop(1),
      summary: (index) => index === 1
        ? { kind: "text", text: summaryText("too long", 2_000) }
        : { kind: "text", text: "## Goal\nStill trunc", finish: "length" },
    });
    await f.prompt("Go.");

    expect(f.summaryBodies).toHaveLength(2);
    expect(summaryPrompt(f.summaryBodies[1]!)).toContain("rejected because it was longer than the allowed size");
    expect(f.checkpoints).toHaveLength(0);
    expect(f.errors()).toEqual([expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED" })]);
    expect(f.diagnostics).toContainEqual(expect.objectContaining({
      kind: "compaction_failure", data: expect.objectContaining({ reason: "summary_rejected", correctionUsed: true }),
    }));
  });

  it("never retries or records a failure for a summary the user stopped", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let stop: () => void = () => {};
    const f = await fixture({
      turn: toolLoop(1),
      summary: () => { stop(); return { kind: "hold", until: held }; },
    });
    stop = () => { void f.runtime.abort(); };
    await f.prompt("Go.");
    release();

    expect(f.summaryBodies).toHaveLength(1);
    expect(f.checkpoints).toHaveLength(0);
    expect(f.errors().filter((error) => error.code === "CONTEXT_COMPACTION_FAILED")).toEqual([]);
    expect(f.events.some(({ event }) => event.type === "compaction_end" && !event.ok && event.error?.code === "TURN_ABORTED")).toBe(true);
  });

  it("sends low reasoning and reserves room for it on a shared output ceiling", async () => {
    const f = await fixture({ turn: toolLoop(1), reasoning: true, thinkingLevel: "high" });
    await f.prompt("Go.");

    expect(f.checkpoints).toHaveLength(1);
    const body = f.summaryBodies[0]!;
    expect(body.reasoning_effort).toBe("low");
    const appendix = f.checkpoints[0]!.summary.slice(f.checkpoints[0]!.summary.indexOf("\n\n<read-files>"));
    const bodyCap = SUMMARY_CAP - estimateSummaryTokens(appendix);
    expect(Number(body.max_completion_tokens ?? body.max_tokens)).toBe(Math.min(8_192, bodyCap + 4_096));
  });
});

describe("checkpoint admission through the runtime (#3099)", () => {
  it("rejects a checkpoint that would not shrink the context, persisting nothing", async () => {
    const f = await fixture({
      turn: () => ({ kind: "text", text: "Short answer." }),
      summary: () => ({ kind: "text", text: summaryText("bigger than the history", 60) }),
    });
    await f.prompt("Hi.");
    await expect(f.runtime.compactManually()).rejects.toThrow(/would not make the context smaller/);
    expect(f.summaryBodies).toHaveLength(1);
    expect(f.checkpoints).toHaveLength(0);
    expect(f.diagnostics).toContainEqual(expect.objectContaining({
      kind: "compaction_failure", data: expect.objectContaining({ reason: "admission", admission: "not_smaller" }),
    }));
    // The boundary did not move: the next request still carries the whole history.
    await f.prompt("Again.");
    expect(JSON.stringify(f.turnBodies.at(-1)!.messages)).toContain("Hi.");
  });

  it("shrinks only the retained Codex user tail when it alone keeps the context over the threshold", async () => {
    // 16K window (Codex): hardLimit 14 720, threshold 14 400, retained users up to 7 360 tokens.
    // Three ~3 400-token user turns put the restored history over 14 400, so the next prompt
    // compacts first; the full 7 360-token retained user tail + ~1 800-token summary + system
    // prompt + tools (~5 500 tokens) crosses 14 400 until admission shrinks older retained users.
    const big = (label: string) => `${label}: ${"please keep these detailed requirements in mind. ".repeat(240)}`;
    const createdAt = "2026-01-01T00:00:00.000Z";
    const history = ["first", "second", "third"].flatMap((label, index) => [
      { id: `u-${index}`, role: "user", content: big(label), createdAt, status: "complete" },
      { id: `a-${index}`, role: "assistant", content: `Answered ${label}.`, createdAt, status: "complete" },
    ]) as UiMessage[];
    const f = await fixture({
      history, contextWindow: 16_000, maxTokens: 4_096, contextStrategy: "codex",
      turn: () => ({ kind: "text", text: "Done." }),
      // A near-cap handoff: with the full retained user tail it lands just over 14 400.
      summary: () => ({ kind: "text", text: summaryText("handoff", 195) }),
    });
    await f.prompt("Current request: finish the release notes.");

    expect(f.timeline.slice(0, 3)).toEqual(["summary", "checkpoint", "turn"]);
    expect(f.summaryBodies).toHaveLength(1);
    const checkpoint = f.checkpoints[0]!;
    const details = checkpoint.details as { retainedTailShrunk?: boolean; contextTokens: number };
    expect(details.retainedTailShrunk).toBe(true);
    const limits = contextBudgetLimitsFor({ contextWindow: 16_000, maxTokens: 4_096 }, "codex");
    expect(automaticCompactionThresholdFor(limits)).toBe(14_400);
    expect(details.contextTokens).toBeLessThan(14_400);
    expect(checkpoint.summary).toContain("handoff");
    const tail = checkpoint.retainedTail as Array<{ content: string }>;
    // The newest retained request is kept whole; older ones gave way.
    expect(tail.at(-1)?.content).toBe(big("third"));
    expect(tail.map((message) => message.content).join("")).not.toContain("first: ");
    expect(f.errors()).toEqual([]);
  });
});

describe("compaction circuit breakers (#3099)", () => {
  it("pauses after three rapid refills in one turn, then allows one attempt per new prompt", async () => {
    const f = await fixture({ turn: toolLoop(5) });
    await f.prompt("Keep reading.");

    // Compactions 1-4 run (the first has no predecessor, 2-4 refill within a round);
    // the fifth would be a fourth consecutive rapid refill and is refused unsent.
    expect(f.checkpoints).toHaveLength(4);
    expect(f.summaryBodies).toHaveLength(4);
    expect((f.checkpoints.at(-1)!.details as { rapidRefillStreak: number }).rapidRefillStreak).toBe(3);
    expect(f.failures().at(-1)).toContain("Automatic context compaction is paused");
    expect(f.errors()).toEqual([expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED" })]);
    expect(f.diagnostics).toContainEqual(expect.objectContaining({
      kind: "compaction_failure", data: expect.objectContaining({ reason: "paused", pause: "rapid_refill" }),
    }));

    await f.prompt("Continue.");
    expect(f.summaryBodies).toHaveLength(5);
    expect(f.checkpoints).toHaveLength(5);
  });

  it("keeps the rapid-refill streak across a runtime restart", async () => {
    const first = await fixture({ turn: toolLoop(4) });
    await first.prompt("Keep reading.");
    expect(first.checkpoints).toHaveLength(4);
    const persisted = first.checkpoints.at(-1)!;
    expect((persisted.details as { rapidRefillStreak: number }).rapidRefillStreak).toBe(3);

    // A fresh runtime restored from the persisted checkpoint gets one attempt
    // for the new prompt, and the very next rapid refill is refused at once.
    const restored = await fixture({ turn: toolLoop(2), compaction: persisted, history: [] });
    await restored.prompt("Resume.");
    expect(restored.checkpoints).toHaveLength(1);
    expect(restored.failures().at(-1)).toContain("Automatic context compaction is paused");
  });

  it("pauses after three consecutive automatic failures and resumes after a manual compaction", async () => {
    let failing = true;
    const f = await fixture({
      turn: (index) => ({ kind: "text", text: `Answer ${index}.`, usage: HIGH_USAGE }),
      summary: () => failing ? { kind: "status", status: 400, message: "summary rejected by provider" } : { kind: "text", text: summaryText("manual") },
    });
    await f.prompt("Turn 1.");
    // Turns 2-4 each try once before their request and fail; turn 5 is refused unsent.
    for (let turn = 2; turn <= 5; turn += 1) await f.prompt(`Turn ${turn}.`);
    expect(f.summaryBodies).toHaveLength(3);
    expect(f.failures()).toHaveLength(4);
    expect(f.failures().at(-1)).toContain("paused after 3 consecutive failures");
    expect(f.checkpoints).toHaveLength(0);
    expect(f.turnBodies).toHaveLength(1);

    failing = false;
    await f.runtime.compactManually();
    expect(f.checkpoints).toHaveLength(1);
    const errorsBefore = f.errors().length;
    await f.prompt("Turn 6.");
    expect(f.errors()).toHaveLength(errorsBefore);
    expect(f.turnBodies).toHaveLength(2);
  });
});
