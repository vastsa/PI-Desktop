import { afterEach, expect, it, vi } from "vitest";
import type { AgentEventEnvelope, ContextCompactionRecord, UiMessage } from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

type Request = {
  model: string;
  messages: Array<{ role: string; content: string | Array<{ text?: string }> | null }>;
  tools?: unknown[];
};

const createdAt = "2026-11-21T00:00:00Z";
const history: UiMessage[] = [
  { id: "old-task", role: "user", content: "Archive the prior fixture.", createdAt },
  { id: "old-reply", role: "assistant", content: "Prior fixture archived.", createdAt, status: "complete" },
];

afterEach(() => vi.unstubAllGlobals());

function completion(textOrTool: string | { id: string; name: string }, input = 100): Response {
  const tool = typeof textOrTool !== "string";
  const delta = tool ? {
    tool_calls: [{ index: 0, id: textOrTool.id, type: "function", function: {
      name: textOrTool.name, arguments: '{"path":"fixture.txt"}',
    } }],
  } : { content: textOrTool };
  const chunk = {
    choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: tool ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: input, completion_tokens: 10, total_tokens: input + 10 },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function messageText(message: Request["messages"][number]): string {
  return typeof message.content === "string"
    ? message.content : message.content?.map((block) => block.text ?? "").join("") ?? "";
}

function fixture(
  respond: (request: Request, summary: boolean, turn: number) => Response | Promise<Response>,
  options: {
    contextWindow?: number;
    history?: UiMessage[];
    toolResult?: string;
    systemPrompt?: string;
    onToolEnd?: () => void;
    onCheckpoint?: () => Promise<void>;
  } = {},
) {
  const events: AgentEventEnvelope[] = [];
  const checkpoints: ContextCompactionRecord[] = [];
  const requests: Request[] = [];
  const timeline: string[] = [];
  const authSent: boolean[] = [];
  const transcript = structuredClone(options.history ?? history);
  const systemRows: UiMessage[] = [];
  const baseUrl = "http://127.0.0.1:9/v1";
  const provider: RuntimeProviderConfig = {
    id: "local", name: "Local fixture", baseUrl, modelId: "manually-entered-model",
    apiStyle: "chat_completions", authKind: "none", apiKey: "",
    supportsReasoning: false, supportedThinkingLevels: ["off"],
    modelConfig: {
      source: "generic", name: "Local fixture", baseUrl, reasoning: false, input: ["text"],
      contextWindow: options.contextWindow ?? 100_000, maxTokens: 8_192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  };
  let turn = 0;
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe(`${baseUrl}/chat/completions`);
    authSent.push(new Headers(init?.headers).has("authorization"));
    const request = JSON.parse(String(init?.body)) as Request;
    requests.push(request);
    const summary = request.messages.some((message) =>
      messageText(message).startsWith("You are a context summarization assistant."));
    timeline.push(summary ? "summary" : "turn");
    return respond(request, summary, summary ? turn : ++turn);
  });
  const runtime = new DesktopAgentRuntime({
    sessionId: "existing-session", mode: "agent", provider, history: transcript, thinkingLevel: "off",
    ...(options.systemPrompt ? { customSystemPrompt: { replace: options.systemPrompt } } : {}),
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: {
      async call<T>(method: string, params: unknown): Promise<T> {
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
        if (method === "tools.execute") return { ok: true, content: options.toolResult ?? "Fixture setup finished." } as T;
        if (method === "session.appendCompaction") {
          checkpoints.push((params as { compaction: ContextCompactionRecord }).compaction);
          timeline.push("checkpoint");
          await options.onCheckpoint?.();
        } else if (method === "session.appendMessage") {
          systemRows.push((params as { message: UiMessage }).message);
        } else {
          throw new Error(`Unexpected host method: ${method}`);
        }
        return undefined as T;
      },
      onNotification: () => () => {},
    },
    onEvent: (envelope) => {
      events.push(envelope);
      if (envelope.event.type === "tool_end") options.onToolEnd?.();
    },
  });
  return { runtime, requests, events, checkpoints, timeline, systemRows, authSent };
}

it("resumes the active goal from the checkpoint before applying input sent during summarization", async () => {
  const goal = "Set up the fixture once.";
  const checkpoint = "Setup is complete. Verify the fixture next.";
  const steering = "Verify the mobile view as well.";
  const f = fixture((_request, summary, turn) => {
    if (summary) {
      f.runtime.steer({ text: steering }, "active-turn", {
        id: "new-input", role: "user", content: steering, createdAt, steering: true,
      });
      return completion(checkpoint);
    }
    return turn === 1 ? completion({ id: "setup-read", name: "Read" }, 86_000) : completion("Fixture verified.");
  });

  try {
    await f.runtime.prompt(goal, "active-goal", "active-turn");

    expect(f.timeline).toEqual(["turn", "summary", "checkpoint", "turn"]);
    const sent = f.requests.at(-1)!.messages.filter((message) => message.role === "user").map(messageText);
    expect(sent).toEqual([goal, expect.stringContaining(checkpoint), steering]);
    expect(sent[1]).toContain("Continue from");
    expect(f.requests.every((request) => request.model === "manually-entered-model")).toBe(true);
    expect(f.authSent).toEqual([false, false, false]);
    expect(f.checkpoints[0]?.details).toMatchObject({ retainedTailMode: "active_turn" });
    const events = f.events.map(({ event }) => event);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "message_end", message: expect.objectContaining({ id: "new-input", content: steering }) }),
        expect.objectContaining({ type: "tool_end", toolCallId: "setup-read", isError: false }),
        expect.objectContaining({ type: "message_end", message: expect.objectContaining({ role: "assistant", content: "Fixture verified." }) }),
      ]),
    );
  } finally {
    await f.runtime.dispose();
  }
});

it("continues after a failed summary with the recent tool result instead of its stale request usage", async () => {
  const goal = "Read the fixture and use its existing result.";
  const latestInput = "Keep the result in the report.";
  const toolResult = "Latest fixture observation.";
  const f = fixture((_request, summary, turn) => {
    if (summary) {
      f.runtime.steer({ text: latestInput }, "recovering-turn", {
        id: "recovery-input", role: "user", content: latestInput, createdAt, steering: true,
      });
      return Response.json({ error: { message: "Fixture summary is unavailable." } }, { status: 400 });
    }
    return turn === 1 ? completion({ id: "read-before-failure", name: "Read" }, 86_000) : completion("Recovered.");
  }, { toolResult });

  try {
    await f.runtime.prompt(goal, "recovery-goal", "recovering-turn");

    expect(f.timeline).toEqual(["turn", "summary", "checkpoint", "turn"]);
    const messages = f.requests.at(-1)!.messages;
    const text = messages.map(messageText);
    expect(text.filter((entry) => entry === goal)).toHaveLength(1);
    expect(text.filter((entry) => entry.includes("automatic context recovery"))).toHaveLength(1);
    expect(text.indexOf(goal)).toBeGreaterThan(text.findIndex((entry) => entry.includes("automatic context recovery")));
    expect(messages.filter((entry) => entry.role === "tool").map(messageText)).toEqual([toolResult]);
    expect(text.filter((entry) => entry === latestInput)).toHaveLength(1);
    expect(text.at(-1)).toBe(latestInput);
    expect(f.events.map(({ event }) => event)).toContainEqual(expect.objectContaining({
      type: "compaction_end", ok: true, fallback: "retained_tail",
    }));
    expect(f.events.filter(({ event }) => event.type === "error")).toEqual([]);
  } finally {
    await f.runtime.dispose();
  }
});

it("shrinks a failed summary's recent window if the full request would not fit", async () => {
  const goal = "Use the latest fixture results.";
  const largeResult = "\u4e2d".repeat(3_600);
  const f = fixture((_request, summary, turn) => {
    if (summary) return Response.json({ error: { message: "Fixture summary is unavailable." } }, { status: 400 });
    return turn === 1 ? completion({ id: "large-read", name: "Read" }, 17_000) : completion("Recovered.");
  }, { contextWindow: 32_000, toolResult: largeResult, systemPrompt: "Instruction ".repeat(3_200) });

  try {
    await f.runtime.prompt(goal);

    expect(f.timeline).toEqual(["turn", "summary", "checkpoint", "turn"]);
    const sent = f.requests.at(-1)!.messages.map(messageText);
    expect(sent).toContain(goal);
    expect(sent.join("")).not.toContain(largeResult);
    expect(f.checkpoints[0]?.details).toMatchObject({ fallback: "retained_tail" });
    expect(f.events.filter(({ event }) => event.type === "error")).toEqual([]);
  } finally {
    await f.runtime.dispose();
  }
});

it("sizes a failed-summary fallback with the new prompt that triggered compaction", async () => {
  const priorResult = "result ".repeat(1_600);
  const input = "Report the following input: " + "datum ".repeat(5_000);
  const f = fixture((_request, summary) => summary
    ? Response.json({ error: { message: "Fixture summary is unavailable." } }, { status: 400 })
    : completion("Reported."), {
    contextWindow: 32_000,
    systemPrompt: "System.",
    history: history.map((message) => message.role === "assistant" ? { ...message, content: priorResult } : message),
  });

  try {
    await f.runtime.prompt(input);

    expect(f.timeline).toEqual(["summary", "checkpoint", "turn"]);
    const sent = f.requests.at(-1)!.messages.map(messageText);
    expect(sent.filter((text) => text === input)).toHaveLength(1);
    expect(sent.some((text) => text.includes(priorResult))).toBe(false);
    expect(f.events.filter(({ event }) => event.type === "error")).toEqual([]);
  } finally {
    await f.runtime.dispose();
  }
});

it.each(["summary", "checkpoint"])("sizes the fallback with input queued during %s", async (arrival) => {
  const goal = "Read the fixture once.";
  const toolResult = "result ".repeat(1_600);
  const input = "Report the following input: " + "datum ".repeat(5_000);
  const queueInput = () => f.runtime.steer({ text: input }, "sizing-turn", {
    id: "large-new-input", role: "user", content: input, createdAt, steering: true,
  });
  const f = fixture((_request, summary, turn) => {
    if (summary) {
      if (arrival === "summary") queueInput();
      return Response.json({ error: { message: "Fixture summary is unavailable." } }, { status: 400 });
    }
    return turn === 1 ? completion({ id: "read-before-sizing", name: "Read" }, 17_000) : completion("Reported.");
  }, {
    contextWindow: 32_000,
    systemPrompt: "System.",
    toolResult,
    async onCheckpoint() {
      if (arrival === "checkpoint" && f.checkpoints.length === 1) {
        await Promise.resolve();
        queueInput();
      }
    },
  });

  try {
    await f.runtime.prompt(goal, "sizing-goal", "sizing-turn");

    expect(f.timeline.filter((step) => step !== "checkpoint")).toEqual(["turn", "summary", "turn"]);
    expect(f.checkpoints).toHaveLength(arrival === "checkpoint" ? 2 : 1);
    const sent = f.requests.at(-1)!.messages.map(messageText);
    expect(sent.filter((text) => text === goal)).toHaveLength(1);
    expect(sent.filter((text) => text === input)).toHaveLength(1);
    expect(sent.some((text) => text.includes(toolResult))).toBe(false);
    expect(JSON.stringify(f.checkpoints).includes(input.trimEnd())).toBe(false);
    expect(f.events.filter(({ event }) => event.type === "compaction_end" && event.ok)).toHaveLength(1);
    expect(f.events.filter(({ event }) => event.type === "error")).toEqual([]);
  } finally {
    await f.runtime.dispose();
  }
});

it("does not charge the next request for steering that belongs to a later batch", async () => {
  const first = "FIRST: " + "datum ".repeat(5_100);
  const second = "SECOND: " + "value ".repeat(5_100);
  const turns: Request[] = [];
  let queuedSecond = false;
  const queueInput = (id: string, input: string) => f.runtime.steer({ text: input }, "batch-turn", {
    id, role: "user", content: input, createdAt, steering: true,
  });
  const f = fixture((request, summary, turn) => {
    if (summary) {
      if (!queuedSecond) {
        queuedSecond = true;
        queueInput("second-correction", second);
      }
      return completion("Resume reporting the fixture.");
    }
    turns.push(request);
    return turn === 1 ? completion({ id: "read-before-corrections", name: "Read" }, 17_000) : completion("Reported.");
  }, {
    contextWindow: 32_000,
    systemPrompt: "System.",
    onToolEnd: () => queueInput("first-correction", first),
  });

  try {
    await f.runtime.prompt("Read the fixture once.", "batch-goal", "batch-turn");

    expect(turns).toHaveLength(3);
    const firstBatch = turns[1]!.messages.map(messageText);
    const secondBatch = turns[2]!.messages.map(messageText);
    expect(firstBatch.filter((text) => text === first)).toHaveLength(1);
    expect(firstBatch.some((text) => text === second)).toBe(false);
    expect(secondBatch.filter((text) => text === second)).toHaveLength(1);
    expect(f.events.filter(({ event }) => event.type === "error")).toEqual([]);
  } finally {
    await f.runtime.dispose();
  }
});

it("fails explicitly when the fallback cannot retain any of the active goal", async () => {
  const f = fixture((_request, summary, turn) => {
    if (summary) return Response.json({ error: { message: "Fixture summary is unavailable." } }, { status: 400 });
    return turn === 1 ? completion({ id: "read-before-no-room", name: "Read" }, 17_000) : completion("Recovered.");
  }, { contextWindow: 32_000, systemPrompt: "Instruction ".repeat(3_238) });

  try {
    await f.runtime.prompt("Verify the report against the updated fixture. ".repeat(10));

    expect(f.timeline).toEqual(["turn", "summary"]);
    expect(f.checkpoints).toEqual([]);
    expect(f.events.map(({ event }) => event)).toContainEqual(expect.objectContaining({
      type: "error", error: expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED" }),
    }));
  } finally {
    await f.runtime.dispose();
  }
});

it("adds the budget reminder without rewriting the compatible endpoint's request prefix", async () => {
  const f = fixture((_request, _summary, turn) => turn === 1
    ? completion({ id: "read-before-reminder", name: "Read" }, 72_000)
    : completion("Done."));

  try {
    await f.runtime.prompt("Read the fixture once.");
    await f.runtime.prompt("Report the final result.");

    expect(f.timeline).toEqual(["turn", "turn", "turn"]);
    const [before, warned, next] = f.requests;
    expect(messageText(warned!.messages.at(-1)!)).toContain("<context_budget>");
    expect(warned!.messages.slice(0, before!.messages.length)).toEqual(before!.messages);
    expect(warned!.tools).toEqual(before!.tools);
    expect(JSON.stringify({ request: next, systemRows: f.systemRows })).not.toContain("<context_budget>");
  } finally {
    await f.runtime.dispose();
  }
});
