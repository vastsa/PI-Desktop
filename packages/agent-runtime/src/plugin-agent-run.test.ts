import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { genericModelConfig } from "./model-capabilities.js";
import { PluginAgentHostCheckError, runPluginAgent, type PluginAgentRunInput, type PluginAgentTool } from "./plugin-agent-run.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

type Captured = {
  headers: IncomingHttpHeaders;
  body: {
    model: string;
    messages?: { role: string; content: unknown; tool_call_id?: string }[];
    input?: unknown[];
    tools?: unknown[];
    prompt_cache_key?: string;
    max_tokens?: number;
    max_completion_tokens?: number;
    reasoning_effort?: string;
    thinking?: { type: string; budget_tokens?: number };
  };
};

function chat(res: ServerResponse, content: string | { name: string; args: string; id?: string }[], usage?: object) {
  const toolCalls = typeof content !== "string";
  const delta = toolCalls ? {
    tool_calls: content.map(({ name, args, id }, index) => ({
      index, id: id ?? `call_${index}`, type: "function", function: { name, arguments: args },
    })),
  } : { content };
  const chunk = { id: "chat-fixture", object: "chat.completion.chunk", created: 1, model: "fixture" };
  sse(res, [
    { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? "tool_calls" : "stop" }] },
    ...(usage ? [{ ...chunk, choices: [], usage }] : []),
    "[DONE]",
  ]);
}

function sse(res: ServerResponse, events: (string | ({ type?: string } & Record<string, unknown>))[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map(event => typeof event === "string" ? `data: ${event}\n\n`
    : `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""));
}

function anthropicReply(res: ServerResponse, calls: { id: string; name: string; args: string }[] | string) {
  sse(res, [
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: "fixture",
      content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 0 } } },
    ...(typeof calls === "string" ? [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: calls } },
      { type: "content_block_stop", index: 0 },
    ] : calls.flatMap(({ id, name, args }, index) => [
      { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } },
      { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: args } },
      { type: "content_block_stop", index },
    ])),
    { type: "message_delta", delta: { stop_reason: typeof calls === "string" ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ]);
}

const usage = (details?: object) => ({ prompt_tokens: 20, completion_tokens: 4, total_tokens: 24,
  ...(details ? { prompt_tokens_details: details } : {}),
});
const query = (q: string, id?: string) => ({ name: "lookup", args: JSON.stringify({ q }), id });
const lookup = (execute: PluginAgentTool["execute"]): PluginAgentTool => ({
  name: "lookup", description: "Look up a public fixture",
  parameters: { type: "object", required: ["q"], properties: { q: { type: "string" } }, additionalProperties: false },
  execute,
});
const read = (execute: PluginAgentTool["execute"]): PluginAgentTool => ({ ...lookup(execute), name: "Read" });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("headless plugin agent over loopback", () => {
  const requests: Captured[] = [];
  let baseUrl: string;
  let handler: (request: Captured, res: ServerResponse) => void;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const json = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(bytes) : bytes;
      const request: Captured = { body: JSON.parse(json.toString()), headers: req.headers };
      requests.push(request);
      handler(request, res);
    });
  });

  beforeEach(async () => {
    vi.stubEnv("PI_CACHE_RETENTION", "short");
    requests.length = 0;
    handler = (_request, res) => chat(res, "done");
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener");
    baseUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });

  function provider(overrides: Partial<RuntimeProviderConfig> = {}): RuntimeProviderConfig {
    return {
      id: "row-1", name: "Loopback fixture", vendorKey: "custom", modelId: "fixture", baseUrl,
      apiKey: "fixture-credential", supportsReasoning: false, supportedThinkingLevels: ["off"], ...overrides,
    };
  }

  function input(overrides: Partial<PluginAgentRunInput> = {}): PluginAgentRunInput {
    const config = overrides.provider ?? provider();
    return {
      provider: config, modelId: config.modelId, pluginId: "plugin.example", profile: "host-profile", maxTurns: 4,
      messages: [{ role: "user", content: "question" }], signal: new AbortController().signal, tools: [], ...overrides,
    };
  }

  it("forwards the provider call ID separately from each tool's validated arguments", async () => {
    handler = (_request, res) => requests.length === 1
      ? chat(res, [query("first", "call_a"), query("second", "call_b")])
      : chat(res, "done");
    const execute = vi.fn(async () => "ok");
    const result = await runPluginAgent(input({ tools: [lookup(execute)] }));
    expect(result.stopReason).toBe("completed");
    expect(execute.mock.calls).toEqual([[{ q: "first" }, "call_a"], [{ q: "second" }, "call_b"]]);
  });

  it("replays only each concurrent run's explicit prefix, model calls, and tool output", async () => {
    handler = ({ body }, res) => {
      const messages = body.messages ?? [];
      const document = String(messages[3]?.content);
      const count = messages.filter(message => message.role === "tool").length;
      if (count === 0) chat(res, [query(`${document}:first`, "call_first")], usage({ cached_tokens: 0, cache_write_tokens: 0 }));
      else if (count === 1) chat(res, [query(`${document}:second`, "call_second")], usage({ cached_tokens: 7 }));
      else chat(res, `summary ${document}`, usage({ cache_write_tokens: 3 }));
    };
    const run = (document: string) => runPluginAgent(input({
      system: "stable instructions",
      messages: [
        { role: "user", content: "stable example" }, { role: "assistant", content: "stable answer" },
        { role: "user", content: document },
      ],
      tools: [lookup(async ({ q }) => `result for ${q}`)],
    }));
    const [a, b] = await Promise.all([run("DOCUMENT-A"), run("DOCUMENT-B")]);
    for (const [result, document, other] of [[a, "DOCUMENT-A", "DOCUMENT-B"], [b, "DOCUMENT-B", "DOCUMENT-A"]] as const) {
      expect(result).toEqual({ text: `summary ${document}`, turns: 3, toolCalls: 2, stopReason: "completed",
        usage: { inputTokens: 50, outputTokens: 12, cacheReadTokens: 7, cacheWriteTokens: 3, incomplete: true } });
      const turns = requests.filter(request => request.body.messages?.[3]?.content === document);
      expect(turns).toHaveLength(3);
      const prefix = turns[0]?.body.messages;
      expect(prefix?.map(message => message.content)).toEqual(["stable instructions", "stable example", "stable answer", document]);
      for (const request of turns) {
        expect(request.body.messages?.slice(0, 4)).toEqual(prefix);
        expect(request.body.tools).toEqual(turns[0]?.body.tools);
        expect(JSON.stringify(request.body)).not.toContain(other);
      }
      expect(turns[2]?.body.messages?.filter(message => message.role === "tool").map(({ tool_call_id, content }) =>
        [tool_call_id, content])).toEqual([
        ["call_first", `result for ${document}:first`], ["call_second", `result for ${document}:second`],
      ]);
    }
    const key = requests[0]?.body.prompt_cache_key;
    expect(key).toMatch(/^pa1_[A-Za-z0-9_-]{43}$/);
    for (const { body, headers } of requests) {
      expect(body.prompt_cache_key).toBe(key);
      expect(headers["x-session-affinity"]).toBe(key);
      expect(headers["session-id"]).toBeUndefined();
      expect(headers.session_id).toBeUndefined();
      expect(body).not.toHaveProperty("previous_response_id");
    }
    expect(requests[0]?.body.messages?.slice(0, 3)).toEqual(
      requests.find(request => request.body.messages?.[3]?.content === "DOCUMENT-B")?.body.messages?.slice(0, 3),
    );
  });

  it("separates routing groups and respects model compatibility and cache opt-out", async () => {
    for (const overrides of [
      {}, {}, { cacheKey: "private grouping" }, { cacheKey: "private grouping" },
      { cacheKey: "other grouping" }, { pluginId: "other-plugin" }, { profile: "other-profile" },
      { provider: provider({ modelId: "other-model" }) }, { provider: provider({ id: "other-row" }) },
      { provider: provider({ baseUrl: `${baseUrl}/other-route` }) },
    ]) {
      expect(await runPluginAgent(input(overrides))).toMatchObject({ text: "done", stopReason: "completed" });
    }
    const keys = requests.map(({ body }) => body.prompt_cache_key);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).toBe(keys[3]);
    expect(new Set(keys).size).toBe(8);
    expect(keys[2]).not.toContain("private grouping");
    expect(requests[0]?.body.tools).toBeUndefined();
    expect(requests[0]?.body.messages).toEqual([{ role: "user", content: "question" }]);
    expect(requests[0]?.headers.authorization).toBe("Bearer fixture-credential");
    expect(JSON.stringify(requests[0]?.body)).not.toContain("fixture-credential");

    const config = provider({
      modelConfig: { ...genericModelConfig("fixture", baseUrl),
        compat: { promptCacheKeyMode: "disabled", sendSessionAffinityHeaders: false } },
    });
    await runPluginAgent(input({ provider: config }));
    vi.stubEnv("PI_CACHE_RETENTION", "none");
    await runPluginAgent(input());
    for (const request of requests.slice(-2)) {
      expect(request.body.prompt_cache_key).toBeUndefined();
      expect(request.headers["x-session-affinity"]).toBeUndefined();
    }
  });

  it("consumes Responses usage without using a continuation pointer or conversation header", async () => {
    handler = (_request, res) => sse(res, [{
      type: "response.completed", response: { id: "mock-response", status: "completed", output: [],
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } } },
    }]);
    const config = provider({ apiStyle: "responses" });
    const result = await runPluginAgent(input({ provider: config }));
    expect(result).toEqual({ text: "", stopReason: "completed", turns: 1, toolCalls: 0,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, incomplete: false } });
    expect(requests[0]?.body.prompt_cache_key).toMatch(/^pa1_/);
    expect(requests[0]?.headers["x-session-affinity"]).toBe(requests[0]?.body.prompt_cache_key);
    expect(requests[0]?.headers["session-id"]).toBeUndefined();
    expect(requests[0]?.body).not.toHaveProperty("previous_response_id");
    expect(requests[0]?.body).not.toHaveProperty("conversation");
  });

  it.each([false, true])("continues a Responses plugin run when the returned call_id exceeds the replay limit (retry=%s)", async (retry) => {
    const longId = "call_" + "x".repeat(79);
    const execute = vi.fn(async () => "offline plugin result");
    const usage = { input_tokens: 12, output_tokens: 3, total_tokens: 15,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
    handler = ({ body }, res) => {
      if (requests.length === 1) {
        const item = { id: "fc_long", type: "function_call", call_id: longId,
          name: "lookup", arguments: "", status: "in_progress" };
        const locator = { output_index: 0, item_id: item.id };
        const args = JSON.stringify({ q: "fixture" });
        const done = { ...item, arguments: args, status: "completed" };
        sse(res, [
          { type: "response.created", response: { id: "response_first", status: "in_progress", output: [] } },
          { type: "response.output_item.added", output_index: 0, item },
          { type: "response.function_call_arguments.delta", ...locator, delta: args },
          { type: "response.function_call_arguments.done", ...locator, arguments: args },
          { type: "response.output_item.done", output_index: 0, item: done },
          { type: "response.completed", response: { id: "response_first", status: "completed", output: [done], usage } },
        ]);
        return;
      }
      const items = body.input as Array<{ type: string; call_id?: string }>;
      if (items.some((item) => item.call_id && item.call_id.length > 64)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "call_id must be at most 64 characters", type: "invalid_request_error" } }));
        return;
      }
      if (retry && requests.length === 2) {
        res.writeHead(429, { "retry-after": "0", "content-type": "application/json" });
        res.end('{"error":{"message":"fixture rate limit"}}');
        return;
      }
      // A completed empty assistant is a valid terminal response for this fixture.
      sse(res, [{ type: "response.completed", response: { id: "response_second", status: "completed", output: [], usage } }]);
    };
    const beforeRetry = vi.fn(async () => undefined);
    const dispatched = vi.fn();
    const result = await runPluginAgent(input({ provider: provider({ apiStyle: "responses" }),
      tools: [lookup(execute)], beforeRetry, dispatched }));
    expect(requests).toHaveLength(retry ? 3 : 2);
    expect(beforeRetry).toHaveBeenCalledTimes(retry ? 1 : 0);
    expect(dispatched.mock.calls).toEqual([[1], [2]]);
    expect(result.retryCount ?? 0).toBe(retry ? 1 : 0);
    if (retry) expect(requests[2]?.body).toEqual(requests[1]?.body);
    expect(execute).toHaveBeenCalledExactlyOnceWith({ q: "fixture" }, `${longId}|fc_long`);
    const items = requests[1].body.input as Array<{ type: string; call_id?: string; id?: string; output?: string }>;
    const call = items.find((item) => item.type === "function_call");
    const output = items.find((item) => item.type === "function_call_output");
    expect(call?.call_id?.length).toBeLessThanOrEqual(64);
    expect(call?.id).toBeUndefined();
    expect(output).toMatchObject({ call_id: call?.call_id, output: "offline plugin result" });
    expect(result).toMatchObject({ stopReason: "completed", turns: 2, toolCalls: 1 });
  });

  it("uses Anthropic-native cache controls and preserves the cache breakpoint on replay", async () => {
    handler = ({ body }, res) => {
      const initial = body.messages?.length === 1;
      const block = initial ? { type: "tool_use", id: "toolu_lookup", name: "lookup", input: { q: "fixture" } }
        : { type: "text", text: "summary" };
      sse(res, [
        { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: "fixture",
          content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: initial ? { ...block, input: {} } : block },
        ...(initial ? [{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"q":"fixture"}' } }]
          : [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "!" } }]),
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: initial ? "tool_use" : "end_turn", stop_sequence: null },
          usage: { output_tokens: 3, cache_creation_input_tokens: 4 } },
        { type: "message_stop" },
      ]);
    };
    const result = await runPluginAgent(input({ provider: provider({ apiStyle: "anthropic_messages" }),
      tools: [lookup(async () => "retrieved")] }));
    expect(result).toMatchObject({ text: "summary!", stopReason: "completed", turns: 2, toolCalls: 1,
      usage: { inputTokens: 24, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 8, incomplete: false } });
    expect(requests[0]?.body.prompt_cache_key).toBeUndefined();
    expect(requests[1]?.body.messages?.[0]).toEqual(requests[0]?.body.messages?.[0]);
    expect(requests[0]?.body.messages?.[0]?.content).toEqual([
      { type: "text", text: "question", cache_control: { type: "ephemeral" } },
    ]);
    expect(requests[1]?.body.tools).toEqual(requests[0]?.body.tools);

    const reasoningProvider = provider({ apiStyle: "anthropic_messages", supportsReasoning: true,
      supportedThinkingLevels: ["off", "high"], modelConfig: { ...genericModelConfig("fixture", baseUrl), reasoning: true } });
    const budgets = [3000, 100];
    for (const maxTokens of budgets) {
      const capped = await runPluginAgent(input({ provider: reasoningProvider, maxTokens, thinkingLevel: "high",
        maxTurns: 1, tools: [lookup(async () => "not reached")] }));
      expect(capped).toMatchObject({ stopReason: "max_turns", turns: 1, toolCalls: 0 });
      expect(requests.at(-1)?.body.max_tokens ?? Infinity).toBeLessThan(maxTokens);
    }
    expect(requests[2]?.body.thinking?.type).toBe("enabled");
    expect(requests[3]?.body.thinking?.type).toBe("disabled");
  });

  it("uses native implicit caching on Google without adding cache or affinity fields", async () => {
    handler = (_request, res) => sse(res, [{
      candidates: [{ content: { role: "model", parts: [{ text: "done" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, thoughtsTokenCount: 1, cachedContentTokenCount: 5 },
    }]);
    const config = provider({ apiStyle: "google_generative_ai", baseUrl: baseUrl.replace(/\/v1$/, "") });
    const result = await runPluginAgent(input({ provider: config }));
    expect(result).toMatchObject({ text: "done", stopReason: "completed",
      usage: { inputTokens: 7, outputTokens: 4, cacheReadTokens: 5, incomplete: true } });
    expect(result.usage).not.toHaveProperty("cacheWriteTokens");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers["x-session-affinity"]).toBeUndefined();
    expect(requests[0]?.body).not.toHaveProperty("prompt_cache_key");
    expect(requests[0]?.body).not.toHaveProperty("cachedContent");
  });

  it("derives the same cache key after reloading Runtime with no retained state", async () => {
    await runPluginAgent(input({ cacheKey: "workflow" }));
    vi.resetModules();
    const reloaded = await import("./plugin-agent-run.js");
    expect(await reloaded.runPluginAgent(input({ cacheKey: "workflow" }))).toMatchObject({ stopReason: "completed" });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.body.prompt_cache_key).toMatch(/^pa1_/);
    expect(requests[1]?.body.prompt_cache_key).toBe(requests[0]?.body.prompt_cache_key);
  });

  it("partitions stable cache keys by agent and project without exposing their IDs", async () => {
    for (const [agentId, projectId] of [["agent-A", "project-A"], ["agent-A", "project-A"],
      ["agent-B", "project-A"], ["agent-A", "project-B"], [undefined, "project-A"], ["agent-A", undefined]]) {
      expect(await runPluginAgent(input({ agentId, projectId }))).toMatchObject({ stopReason: "completed" });
    }
    const keys = requests.map(({ body }) => body.prompt_cache_key);
    expect(keys[0]).toBe(keys[1]);
    expect(new Set(keys).size).toBe(5);
    expect(JSON.stringify(requests)).not.toMatch(/agent-[AB]|project-[AB]/);
  });

  it("caps requested output and counts cache reads and writes toward the cumulative budget", async () => {
    const execute = vi.fn(async () => "called once");
    handler = ({ body }, res) => chat(res, [query("term", `call_${body.messages?.length}`)],
      { ...usage({ cached_tokens: 7, cache_write_tokens: 3 }), prompt_tokens: 60, total_tokens: 64 });
    const result = await runPluginAgent(input({ maxTokens: 128, tools: [lookup(execute)] }));
    expect(result).toMatchObject({ stopReason: "max_tokens", turns: 2, toolCalls: 1,
      usage: { inputTokens: 100, outputTokens: 8, cacheReadTokens: 14, cacheWriteTokens: 6 } });
    expect(execute).toHaveBeenCalledExactlyOnceWith({ q: "term" }, "call_1");
    const caps = requests.map(({ body }) => body.max_tokens ?? body.max_completion_tokens ?? Infinity);
    expect(caps[0]).toBeLessThan(128);
    expect(caps[1]).toBeLessThan(64);
    expect(caps[1]).toBeGreaterThan(0);
    expect(await runPluginAgent(input({ maxTokens: 1 }))).toMatchObject({ stopReason: "max_tokens", turns: 0 });
    expect(requests).toHaveLength(2);
  });

  it("reports provider truncation without a caller budget and never dispatches partial calls", async () => {
    const execute = vi.fn(async () => "unexpected");
    handler = (_, res) => {
      const chunk = { id: "truncated", object: "chat.completion.chunk", created: 1, model: "fixture" };
      const delta = { content: "partial", tool_calls: [{ index: 0, id: "cut", type: "function",
        function: { name: "lookup", arguments: '{"q":"term"}' } }] };
      sse(res, [{ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "length" }] }, "[DONE]"]);
    };
    expect(await runPluginAgent(input({ tools: [lookup(execute)] }))).toMatchObject({ stopReason: "max_tokens", turns: 1 });
    expect(execute).not.toHaveBeenCalled();
  });

  it("pauses before each dispatch, drains queued text after tool results, and accepts a pending final follow-up", async () => {
    const paused = deferred<void>();
    const entered = deferred<void>();
    const duringTool = ["first follow-up"];
    const events: unknown[] = [];
    const execute = vi.fn(async () => "tool result");
    let queue = ["queued at start"];
    const beforeTurn = vi.fn(async () => {
      if (!requests.length) {
        entered.resolve();
        await paused.promise;
      }
      return queue.splice(0);
    });
    handler = (_request, res) => {
      if (requests.length === 1) {
        queue.push(...duringTool);
        chat(res, [query("term")]);
      } else if (requests.length === 2) {
        const chunk = { id: "chat-fixture", object: "chat.completion.chunk", created: 1, model: "fixture" };
        sse(res, [
          ...[{ reasoning_content: "hidden chain" }, { content: "one" }, { content: " two" }].map(delta => ({
            ...chunk, choices: [{ index: 0, delta, finish_reason: null }],
          })),
          { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          "[DONE]",
        ]);
      } else chat(res, "updated");
    };
    const running = runPluginAgent(input({ beforeTurn, hasPending: () => queue.length > 0, tools: [lookup(execute)],
      onEvent: event => {
        events.push(event);
        if (event.text === "one") queue = ["last follow-up"];
      } }));
    await Promise.race([entered.promise, running]);
    expect(requests).toHaveLength(0);
    expect(events).toEqual([]);
    paused.resolve();
    expect(await running).toMatchObject({ stopReason: "completed", text: "updated", turns: 3, toolCalls: 1 });
    expect(beforeTurn).toHaveBeenCalledTimes(3);
    expect(beforeTurn).toHaveBeenLastCalledWith({ text: "one two", turn: 2 });
    expect(execute).toHaveBeenCalledOnce();
    expect(requests[0]?.body.messages?.map(message => message.content)).toEqual(["question", "queued at start"]);
    expect(requests[1]?.body.messages?.slice(-2).map(message => [message.role, message.content])).toEqual([
      ["tool", "tool result"], ["user", "first follow-up"],
    ]);
    expect(requests[2]?.body.messages?.slice(-2).map(message => [message.role, message.content])).toEqual([
      ["assistant", "one two"], ["user", "last follow-up"],
    ]);
    expect(events).toEqual([
      { type: "turn", turn: 1 }, { type: "tool", name: "lookup", turn: 1 }, { type: "turn", turn: 2 },
      { type: "text", text: "one", turn: 2 }, { type: "text", text: " two", turn: 2 },
      { type: "turn", turn: 3 }, { type: "text", text: "updated", turn: 3 },
    ]);
  });

  it("requires both queue callbacks and sufficient budget for a terminal follow-up", async () => {
    const hasPending = vi.fn(() => true);
    expect(await runPluginAgent(input({ hasPending }))).toMatchObject({ stopReason: "completed", turns: 1 });
    expect(hasPending).not.toHaveBeenCalled();

    handler = (_request, res) => chat(res, "done", usage());
    let queue = ["ab".repeat(200)];
    const beforeTurn = vi.fn(async () => requests.length > 1 ? queue.splice(0) : []);
    expect(await runPluginAgent(input({ beforeTurn, hasPending, maxTokens: 40 }))).toMatchObject({
      stopReason: "max_tokens", turns: 1, text: "done",
    });
    expect(beforeTurn).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(2);
  });

  it("does not dispatch or emit events after cancellation while the turn gate is paused", async () => {
    const entered = deferred<void>();
    const paused = deferred<string[]>();
    const controller = new AbortController();
    const onEvent = vi.fn();
    const running = runPluginAgent(input({ signal: controller.signal, onEvent, beforeTurn: async () => {
      entered.resolve();
      return paused.promise;
    } }));
    await entered.promise;
    controller.abort("timeout");
    expect(await running).toMatchObject({ stopReason: "timeout", turns: 0 });
    paused.resolve(["late message"]);
    expect(onEvent).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it("does not replay a repeated tool call ID or dispatch after a denied turn check", async () => {
    const execute = vi.fn(async () => "tool result");
    handler = (_request, res) => chat(res, [query("term", "reused")]);
    const beforeTurn = vi.fn(async () => {
      if (requests.length) throw Object.assign(new Error("private denial"), { code: "DENIED" });
      return [];
    });
    expect(await runPluginAgent(input({ beforeTurn, tools: [lookup(execute)] }))).toMatchObject({
      stopReason: "denied", turns: 1, toolCalls: 1,
    });
    expect(requests).toHaveLength(1);
    expect(await runPluginAgent(input({ tools: [lookup(execute)] }))).toMatchObject({
      stopReason: "failed", turns: 2, toolCalls: 1,
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("applies explicit thinking and attaches only validated images to the last initial user message", async () => {
    const modelConfig = { ...genericModelConfig("fixture", baseUrl), input: ["text", "image"] as const,
      reasoning: true, compat: { supportsReasoningEffort: true } };
    const config = provider({ modelConfig: { ...modelConfig, input: [...modelConfig.input] },
      supportsReasoning: true, supportedThinkingLevels: ["off", "low", "high"] });
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const attachment = { mimeType: "image/png", data };
    expect(await runPluginAgent(input({ provider: config, thinkingLevel: "high", attachments: [attachment],
      messages: [{ role: "user", content: "example" }, { role: "assistant", content: "answer" },
        { role: "user", content: "question" }], beforeTurn: async () => ["queued"],
    }))).toMatchObject({ stopReason: "completed" });
    expect(requests[0]?.body.reasoning_effort).toBe("high");
    expect(requests[0]?.body.messages?.map(message => message.content)).toEqual([
      "example", "answer", [{ type: "text", text: "question" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }], "queued",
    ]);
    for (const [overrides, code] of [
      [{ attachments: [{ ...attachment, data: "not base64" }] }, "IMAGE_UNSUPPORTED"],
      [{ attachments: [{ ...attachment, mimeType: "image/svg+xml" }] }, "IMAGE_UNSUPPORTED"],
      [{ attachments: [{ ...attachment, mimeType: "image/jpeg" }] }, "IMAGE_UNSUPPORTED"],
      [{ attachments: Array.from({ length: 9 }, () => attachment) }, "IMAGE_TOO_LARGE"],
      [{ attachments: [attachment], messages: [{ role: "assistant", content: "no user" }] }, "IMAGE_UNSUPPORTED"],
      [{ attachments: [attachment], provider: provider() }, "IMAGE_UNSUPPORTED"],
    ] satisfies [Partial<PluginAgentRunInput>, string][]) {
      expect(await runPluginAgent(input({ provider: config, ...overrides }))).toMatchObject({ stopReason: "failed", turns: 0,
        error: { code, stage: "context", retryable: false } });
    }
    expect(requests).toHaveLength(1);
  });

  it("feeds validation and trusted built-in errors back in order without skipping successful siblings", async () => {
    const execute = vi.fn(async ({ q }) => {
      if (q === "missing") throw Object.assign(new Error("private path"), { recoverableCode: "FILE_NOT_FOUND" });
      return "tool output";
    });
    const onEvent = vi.fn();
    handler = (_request, res) => anthropicReply(res, requests.length === 1 ? [
      { name: "Read", args: "{}", id: "invalid_args" },
      { name: "Read", args: '{"q":"missing"}', id: "missing_file" },
      { name: "Read", args: '{"q":"ok"}', id: "valid" },
    ] : "recovered");
    const result = await runPluginAgent(input({ provider: provider({ apiStyle: "anthropic_messages" }), tools: [read(execute)], onEvent }));
    expect(result).toMatchObject({ stopReason: "completed", text: "recovered", turns: 2, toolCalls: 2, recoveredToolErrors: 2 });
    expect(execute.mock.calls).toEqual([[{ q: "missing" }, "missing_file"], [{ q: "ok" }, "valid"]]);
    expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(["turn", "tool", "tool", "turn", "text"]);
    const content = requests[1]?.body.messages?.at(-1)?.content;
    expect(content).toEqual([
      expect.objectContaining({ tool_use_id: "invalid_args", is_error: true }),
      expect.objectContaining({ tool_use_id: "missing_file", is_error: true }),
      expect.objectContaining({ tool_use_id: "valid", content: expect.stringContaining("tool output") }),
    ]);
    expect(JSON.stringify(content)).toContain("TOOL_INVALID_ARGUMENTS");
    expect(JSON.stringify(content)).toContain("FILE_NOT_FOUND");
    expect(JSON.stringify(content)).not.toContain("private path");
  });

  it.each(["duplicate", "   "])("rejects a batch with a later invalid ID (%j) before effects", async id => {
    const execute = vi.fn(async () => "not reached");
    handler = (_request, res) => chat(res, [query("first", "duplicate"), query("second", id)]);
    expect(await runPluginAgent(input({ tools: [lookup(execute)] }))).toMatchObject({ stopReason: "failed", turns: 1, toolCalls: 0 });
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("does not let a later call reuse the ID of an earlier rejected argument set", async () => {
    const execute = vi.fn(async () => "not reached");
    handler = (_request, res) => chat(res, requests.length === 1
      ? [{ name: "lookup", id: "call", args: "{}" }]
      : [query("now valid", "call")]);
    expect(await runPluginAgent(input({ tools: [lookup(execute)] }))).toMatchObject({ stopReason: "failed",
      turns: 2, toolCalls: 0, recoveredToolErrors: 1, error: { code: "MODEL_RESPONSE_ERROR", stage: "validation" } });
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
  });

  it("stops on the third consecutive equivalent failure and does not dispatch remaining calls", async () => {
    const execute = vi.fn(async () => { throw { recoverableCode: "FILE_NOT_FOUND" }; });
    const later = vi.fn(async () => "not reached");
    const tool = read(execute);
    tool.parameters = { type: "object", required: ["nested"], properties: { nested: { type: "object" } } };
    handler = (_request, res) => chat(res, [
      { name: "Read", args: requests.length === 2 ? '{"nested":{"b":2,"a":1}}' : '{"nested":{"a":1,"b":2}}', id: `call_${requests.length}` },
      ...(requests.length === 3 ? [query("later", "later")] : []),
    ]);
    expect(await runPluginAgent(input({ tools: [tool, lookup(later)] }))).toMatchObject({
      stopReason: "failed", turns: 3, toolCalls: 3, recoveredToolErrors: 2,
      error: { code: "TOOL_REPEATED_FAILURE", stage: "tool", retryable: false, toolName: "Read", turn: 3 },
    });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(later).not.toHaveBeenCalled();
    expect(requests[1]?.body.messages?.at(-1)?.content).not.toContain("different approach");
    expect(requests[2]?.body.messages?.at(-1)?.content).toContain("Change the arguments or use a different approach");
    expect(requests).toHaveLength(3);
  });

  it("resets the streak after a successful tool call or a change of error with identical arguments", async () => {
    const missing = "FILE_NOT_FOUND";
    const outcomes = [missing, missing, "RESULT_TOO_LARGE", missing, missing, null, missing, missing];
    const execute = vi.fn(async () => {
      const recoverableCode = outcomes[execute.mock.calls.length - 1];
      if (recoverableCode) throw { recoverableCode };
      return "success";
    });
    handler = (_request, res) => chat(res, requests.length === 1
      ? outcomes.map((_, index) => ({ ...query("same args", `call_${index}`), name: "Read" }))
      : "done");
    expect(await runPluginAgent(input({ tools: [read(execute)] }))).toMatchObject({
      stopReason: "completed", turns: 2, toolCalls: 8, recoveredToolErrors: 7,
    });
    const toolOutputs = requests[1]?.body.messages?.filter(message => message.role === "tool");
    expect(toolOutputs?.filter(message => String(message.content).includes("different approach"))
      .map(message => message.tool_call_id)).toEqual(["call_1", "call_4", "call_7"]);
  });

  it("distinguishes a host fence failure from an external tool using the same error code", async () => {
    handler = (_request, res) => chat(res, [query("term")]);
    for (const trusted of [true, false]) {
      const result = await runPluginAgent(input({ tools: [lookup(async () => {
        if (trusted) throw new PluginAgentHostCheckError();
        throw { code: "HOST_CHECK_FAILED" };
      })] }));
      expect(result).toMatchObject({ stopReason: "failed", error: { stage: "tool", retryable: false,
        code: trusted ? "HOST_CHECK_FAILED" : "TOOL_OUTCOME_UNKNOWN" } });
    }
  });

  it("never turns an external lookalike error into a model tool result", async () => {
    const execute = vi.fn(async () => { throw { recoverableCode: "FILE_NOT_FOUND", message: "private external failure" }; });
    handler = (_request, res) => chat(res, [query("first", "first"), query("second", "second")]);
    const result = await runPluginAgent(input({ tools: [lookup(execute)] }));
    expect(result).toMatchObject({ stopReason: "failed", turns: 1, toolCalls: 1,
      error: { code: "TOOL_OUTCOME_UNKNOWN", stage: "tool", retryable: false, toolName: "lookup", turn: 1 } });
    expect(result.recoveredToolErrors).toBeUndefined();
    expect(execute).toHaveBeenCalledExactlyOnceWith({ q: "first" }, "first");
    expect(JSON.stringify(result)).not.toContain("private external failure");
  });

  it("distinguishes missing usage, denied tools, budget, and sanitized failures", async () => {
    const execute = vi.fn(async () => "never");
    handler = (_request, res) => chat(res, [
      { name: "lookup", args: "{}", id: "bad" }, { name: "undeclared", args: "{}", id: "bad" },
    ], usage());
    expect(await runPluginAgent(input({ tools: [lookup(execute)] }))).toMatchObject({ stopReason: "denied", turns: 1, toolCalls: 0,
      usage: { inputTokens: 20, outputTokens: 4, incomplete: true },
      error: { code: "PERMISSION_DENIED", stage: "validation", retryable: false, turn: 1 } });
    handler = (_request, res) => chat(res, [query("term")]);
    expect(await runPluginAgent(input({ tools: [lookup(execute)], maxTurns: 1 }))).toMatchObject({ stopReason: "max_turns", turns: 1, toolCalls: 0 });
    expect(execute).not.toHaveBeenCalled();
    for (const code of ["DENIED", "OTHER"]) {
      const result = await runPluginAgent(input({ tools: [lookup(async () => {
        throw Object.assign(new Error("sensitive tool error"), { code });
      })] }));
      expect(result).toMatchObject({ stopReason: code === "DENIED" ? "denied" : "failed", turns: 1, toolCalls: 1 });
      expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, incomplete: true });
      expect(JSON.stringify(result)).not.toContain("sensitive tool error");
    }
    handler = (_request, res) => { res.writeHead(500); res.end("private-provider-error"); };
    const result = await runPluginAgent(input());
    expect(result).toMatchObject({ stopReason: "failed", turns: 1, toolCalls: 0 });
    expect(requests).toHaveLength(5);
    expect(JSON.stringify(result)).not.toContain("private-provider-error");
  });

  it.each([
    [401, "incorrect API key", "MODEL_AUTH_FAILED", "model"],
    [404, "model not found", "MODEL_UNAVAILABLE", "model"],
    [400, "maximum context length exceeded", "CONTEXT_OVERFLOW", "context"],
    [503, "upstream unavailable", "MODEL_RESPONSE_ERROR", "model"],
  ])("returns a sanitized terminal error for HTTP %i", async (status, detail, code, stage) => {
    handler = (_request, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `${detail}: private response payload` } }));
    };
    const beforeRetry = vi.fn(async () => undefined);
    const result = await runPluginAgent(input({ beforeRetry }));
    expect(result).toMatchObject({ stopReason: "failed", turns: 1,
      error: { code, stage, retryable: false, turn: 1 } });
    expect(JSON.stringify(result)).not.toContain("private response payload");
    expect(requests).toHaveLength(1);
    expect(beforeRetry).not.toHaveBeenCalled();
  });

  it("retries a loopback 429 without double-counting the turn or changing the no-auth request", async () => {
    const dispatched = vi.fn();
    const beforeTurn = vi.fn(async () => ["queued"]);
    const beforeRetry = vi.fn(async () => {
      expect(requests).toHaveLength(1);
      expect(dispatched.mock.calls).toEqual([[1]]);
    });
    handler = (_request, res) => {
      if (requests.length === 1) {
        res.writeHead(429, { "retry-after": "0", "content-type": "application/json" });
        res.end('{"error":{"message":"private rate limit detail"}}');
      } else chat(res, "retried", usage());
    };
    const onEvent = vi.fn();
    const result = await runPluginAgent(input({ provider: provider({ authKind: "none" }),
      dispatched, beforeTurn, beforeRetry, onEvent }));
    expect(result).toMatchObject({ stopReason: "completed", text: "retried", turns: 1, retryCount: 1,
      usage: { inputTokens: 20, outputTokens: 4 } });
    expect(result.error).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.body).toEqual(requests[0]?.body);
    expect(requests[0]?.body.messages?.at(-1)?.content).toBe("queued");
    expect(requests.every(request => !request.headers.authorization)).toBe(true);
    expect(dispatched.mock.calls).toEqual([[1]]);
    expect(beforeTurn).toHaveBeenCalledOnce();
    expect(beforeRetry).toHaveBeenCalledOnce();
    expect(onEvent.mock.calls.filter(([event]) => event.type === "turn")).toEqual([[{ type: "turn", turn: 1 }]]);

    expect(await runPluginAgent(input({ dispatched, maxTokens: 1 }))).toMatchObject({ stopReason: "max_tokens", turns: 0 });
    expect(requests).toHaveLength(2);
    expect(dispatched.mock.calls).toEqual([[1]]);
  });

  it("reports long Retry-After as rate limiting rather than a run timeout", async () => {
    handler = (_request, res) => {
      res.writeHead(429, { "retry-after": "180", "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Too many requests" } }));
    };
    const result = await runPluginAgent(input());
    expect(result).toMatchObject({ stopReason: "failed", error: { code: "MODEL_RATE_LIMITED", retryable: true } });
    expect(requests).toHaveLength(1);
  });

  it("does not retry or expose terminal 429 quota errors even if the adapter drops the code", async () => {
    handler = (_request, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: 1308, message: "private provider detail" } }));
    };
    const result = await runPluginAgent(input());
    expect(result).toMatchObject({ stopReason: "failed", error: { code: "MODEL_RESPONSE_ERROR", retryable: false } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it.each(["turn", "retry"])("fails closed on a non-permission host check before %s", async phase => {
    handler = (_request, res) => { res.writeHead(429); res.end(); };
    const check = async () => { throw new Error("private host failure"); };
    const result = await runPluginAgent(input(phase === "turn" ? { beforeTurn: check } : { beforeRetry: check }));
    expect(result).toMatchObject({ stopReason: "failed", error: { code: "HOST_CHECK_FAILED", retryable: false } });
    expect(requests).toHaveLength(phase === "turn" ? 0 : 1);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("stops before a retry if the host revokes permission", async () => {
    handler = (_request, res) => { res.writeHead(429, { "retry-after": "0" }); res.end("private response"); };
    const beforeRetry = vi.fn(async () => { throw { code: "DENIED", message: "private denial" }; });
    const result = await runPluginAgent(input({ beforeRetry }));
    expect(result).toMatchObject({ stopReason: "denied", turns: 1, toolCalls: 0,
      error: { code: "PERMISSION_DENIED", retryable: false, turn: 1 } });
    expect(result.retryCount).toBeUndefined();
    expect(beforeRetry).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("cancels an in-flight model request and abandons a timed-out tool without starting later calls", async () => {
    const controller = new AbortController();
    const arrived = deferred<void>();
    handler = () => arrived.resolve();
    const pendingRequest = runPluginAgent(input({ signal: controller.signal }));
    await arrived.promise;
    controller.abort("revoked");
    expect(await pendingRequest).toMatchObject({ stopReason: "cancelled", turns: 1, toolCalls: 0 });
    expect(await runPluginAgent(input({ signal: controller.signal }))).toMatchObject({ stopReason: "cancelled", turns: 0 });

    const timed = new AbortController();
    handler = (_request, res) => chat(res, [query("first", "call_1"), query("later", "call_2")]);
    const started = deferred<void>();
    const toolResult = deferred<string>();
    const execute = vi.fn(() => { started.resolve(); return toolResult.promise; });
    const running = runPluginAgent(input({ signal: timed.signal, tools: [lookup(execute)] }));
    await started.promise;
    timed.abort("timeout");
    expect(await running).toMatchObject({ stopReason: "timeout", turns: 1, toolCalls: 1,
      error: { code: "TOOL_OUTCOME_UNKNOWN", stage: "tool", retryable: false, toolName: "lookup", turn: 1 } });
    toolResult.reject(new Error("late tool failure"));
    expect(execute).toHaveBeenCalledExactlyOnceWith({ q: "first" }, "call_1");
    expect(requests).toHaveLength(2);
  });
});
