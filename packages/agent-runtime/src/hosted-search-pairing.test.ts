import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { convertToLlm } from "./pi-runtime-messages.js";

type AnyRecord = Record<string, unknown>;

const usage = {
  input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "toolUse"): AssistantMessage {
  return {
    role: "assistant", content, api: "anthropic-messages", provider: "anthropic",
    model: "claude-test", usage, stopReason, timestamp: 2,
  };
}

const searchUse = {
  type: "hostedSearch", phase: "server_tool_use", blockId: "srv_1",
  name: "web_search", input: { query: "fixture" },
} as const;
const searchResult = {
  type: "hostedSearch", phase: "web_search_tool_result", blockId: "srv_1",
  wire: { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] },
} as const;
const toolCall = { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.txt" } } as const;

/** Stream ended after the search opened: the model then called a local tool. */
function interruptedSearchTurn(): AgentMessage[] {
  return [
    { role: "user", content: "check the docs", timestamp: 1 },
    assistant([searchUse, { type: "text", text: "" }, toolCall]),
    {
      role: "toolResult", toolCallId: "toolu_1", toolName: "read",
      content: [{ type: "text", text: "contents" }], isError: false, timestamp: 3,
    },
  ] as AgentMessage[];
}

function withCapturedWarnings<T>(run: () => T): { result: T; warnings: unknown[][] } {
  const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    return { result: run(), warnings: spy.mock.calls };
  } finally {
    spy.mockRestore();
  }
}

/** Send a context through the real Anthropic adapter and return the request body. */
async function anthropicRequest(messages: unknown[]): Promise<AnyRecord> {
  const { streamSimple } = await import("@earendil-works/pi-ai/api/anthropic-messages");
  let request: AnyRecord | undefined;
  const sse =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"model":"claude-test","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const stream = streamSimple(
    {
      id: "claude-test", api: "anthropic-messages", provider: "anthropic", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000, maxTokens: 1_000, baseUrl: "http://localhost",
    } as never,
    { messages } as never,
    {
      apiKey: "test",
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        request = JSON.parse(String(init?.body));
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }) as never,
    } as never,
  );
  for await (const _event of stream) { /* drain */ }
  if (!request) throw new Error("request was not sent");
  return request;
}

function assistantBlockTypes(request: AnyRecord): string[] {
  const messages = request.messages as { role: string; content: AnyRecord[] }[];
  return messages.filter((m) => m.role === "assistant").flatMap((m) => m.content.map((b) => String(b.type)));
}

describe("unpaired hosted-search blocks at the provider request boundary", () => {
  it("keeps a session usable after a search stream ended without its result", async () => {
    const { result, warnings } = withCapturedWarnings(() => convertToLlm(interruptedSearchTurn()));
    const request = await anthropicRequest(result);
    // Anthropic answers 400 for a server_tool_use without its result block.
    expect(assistantBlockTypes(request)).not.toContain("server_tool_use");
    expect(assistantBlockTypes(request)).toContain("tool_use");
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[0])).not.toContain("fixture");
  });

  it("drops a result whose search block is missing", () => {
    const messages = [assistant([searchResult, { type: "text", text: "answer" }], "stop")] as AgentMessage[];
    const { result } = withCapturedWarnings(() => convertToLlm(messages));
    expect((result[0] as AssistantMessage).content).toEqual([{ type: "text", text: "answer" }]);
  });

  it("leaves paired searches and single-block provider phases unchanged", () => {
    const openAiSearch = {
      type: "hostedSearch", phase: "web_search_call", blockId: "ws_1",
      wire: { type: "web_search_call", id: "ws_1", status: "completed" },
    } as const;
    const paired = assistant([searchUse, searchResult, { type: "text", text: "answer" }], "stop");
    const single = assistant([openAiSearch, { type: "text", text: "answer" }], "stop");
    const { result, warnings } = withCapturedWarnings(() => convertToLlm([paired, single] as AgentMessage[]));
    expect(result[0]).toBe(paired);
    expect(result[1]).toBe(single);
    expect(warnings).toHaveLength(0);
  });

  it("does not mutate the stored message", () => {
    const messages = interruptedSearchTurn();
    const snapshot = structuredClone(messages);
    withCapturedWarnings(() => convertToLlm(messages));
    expect(messages).toEqual(snapshot);
  });
});
