import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { genericModelConfig } from "./model-capabilities.js";
import { runPluginAgent, type PluginAgentRunInput, type PluginAgentTool } from "./plugin-agent-run.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

type Captured = {
  headers: IncomingHttpHeaders;
  body: {
    model: string;
    messages?: { role: string; content: unknown; tool_call_id?: string }[];
    input?: unknown[];
    tools?: unknown[];
    prompt_cache_key?: string;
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

const usage = (details?: object) => ({ prompt_tokens: 20, completion_tokens: 4, total_tokens: 24,
  ...(details ? { prompt_tokens_details: details } : {}),
});
const query = (q: string, id?: string) => ({ name: "lookup", args: JSON.stringify({ q }), id });
const lookup = (execute: PluginAgentTool["execute"]): PluginAgentTool => ({
  name: "lookup", description: "Look up a public fixture",
  parameters: { type: "object", required: ["q"], properties: { q: { type: "string" } }, additionalProperties: false },
  execute,
});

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

  it("distinguishes missing usage, denied tools, invalid arguments, budget, and sanitized failures", async () => {
    const execute = vi.fn(async () => "never");
    handler = (_request, res) => chat(res, [query("term"), { name: "undeclared", args: "{}", id: "call_bad" }], usage());
    expect(await runPluginAgent(input({ tools: [lookup(execute)] }))).toMatchObject({ stopReason: "denied", turns: 1, toolCalls: 0,
      usage: { inputTokens: 20, outputTokens: 4, incomplete: true } });
    handler = (_request, res) => chat(res, [{ name: "lookup", args: "{}" }]);
    expect(await runPluginAgent(input({ tools: [lookup(execute)] }))).toMatchObject({ stopReason: "failed", turns: 1, toolCalls: 0 });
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
    expect(requests).toHaveLength(6);
    expect(JSON.stringify(result)).not.toContain("private-provider-error");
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
    expect(await running).toMatchObject({ stopReason: "timeout", turns: 1, toolCalls: 1 });
    toolResult.reject(new Error("late tool failure"));
    expect(execute).toHaveBeenCalledExactlyOnceWith({ q: "first" });
    expect(requests).toHaveLength(2);
  });
});
