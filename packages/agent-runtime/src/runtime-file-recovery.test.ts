import { afterEach, expect, it, vi } from "vitest";
import type { AgentEventEnvelope, UiMessage } from "@pi-desktop/shared";
import { DesktopAgentRuntime, type AgentRuntimeOptions } from "./runtime.js";

type Call = { id: string; name: string; args: Record<string, unknown> };
type Request = { messages: Array<{ role: string; content?: string; tool_call_id?: string }> };
type HostCall = { toolCallId?: string; path?: string; args?: { path?: string } };
type FixtureHost = (method: string, params: HostCall) => unknown;
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dispose) => dispose()));
  vi.unstubAllGlobals();
});

function fixture(
  rounds: readonly (Call[] | undefined)[],
  host: FixtureHost,
  options: Pick<AgentRuntimeOptions, "projectInstructions" | "history" | "compactionStrategy"> = {},
) {
  const requests: Request[] = [];
  const events: AgentEventEnvelope["event"][] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)) as Request);
    const calls = rounds[requests.length - 1];
    const delta = calls ? { role: "assistant", tool_calls: calls.map((call, index) => ({
      index, id: call.id, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })) } : { role: "assistant", content: "Completed fixture." };
    const frame = (value: unknown, finish: string | null) => `data: ${JSON.stringify({
      id: "completion", object: "chat.completion.chunk", created: 1, model: "fixture",
      choices: [{ index: 0, delta: value, finish_reason: finish }],
    })}\n\n`;
    return new Response(frame(delta, null) + frame({}, calls ? "tool_calls" : "stop") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const runtime = new DesktopAgentRuntime({
    sessionId: "file-recovery", mode: "agent", thinkingLevel: "off", projectPath: "/fixture",
    provider: {
      id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "http://provider.invalid/v1",
      apiKey: "fixture-only", apiStyle: "chat_completions", supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { async call<T>(method: string, params: unknown): Promise<T> {
      return await host(method, params as HostCall) as T;
    } },
    onEvent: ({ event }) => events.push(event),
    ...options,
  });
  cleanup.push(() => runtime.dispose());
  return { runtime, requests, events };
}

function result(request: Request, id: string) {
  return request.messages.find((message) => message.role === "tool" && message.tool_call_id === id)?.content;
}

const edit = (id: string): Call => ({
  id, name: "Edit", args: { path: "fixture.txt", tag: "ABCD", ops: "PUT 1.=1:\n+fresh" },
});
const read = (id: string, path: string): Call => ({ id, name: "Read", args: { path } });

it.each([false, true])("counts failures once per assistant batch and stops with an immediate sibling (Host batching: %s)", async (supported) => {
  const delivered: string[] = [];
  const f = fixture(
    [[edit("a"), edit("b"), edit("c")], [edit("d")], [edit("e")],
      [{ id: "missing", name: "Missing", args: {} }, edit("f")]],
    (method, params) => {
      if (method === "tools.fileBatchCapabilities") return { version: 1, supported };
      if (method === "tools.fileBatchRegister") return { ticket: params.toolCallId };
      if (method === "tools.execute" && params.toolCallId) {
        delivered.push(params.toolCallId);
        return { ok: false, errorCode: "EDIT_TAG_MISMATCH", content: "stale tag" };
      }
    },
  );
  await f.runtime.prompt("Fix the typo.");
  expect(f.requests).toHaveLength(4);
  expect(delivered.sort()).toEqual(["a", "b", "c", "d", "e", "f"]);
  expect(f.events.filter((event) => event.type === "error").map((event) => event.error.code))
    .toEqual(["MUTATION_RETRY_BUDGET_EXHAUSTED"]);
  expect(f.events.filter((event) => event.type === "agent_end")).toHaveLength(1);
  expect(f.runtime.getStatus().isRunning).toBe(false);
});

it("keeps system rules stable and delivers conflicting sibling rules only for their paths", async () => {
  const root = { source: "AGENTS.md", content: "DEFAULT_FORMAT: spaces." };
  const f = fixture([[read("pkg", "pkg/a.ts")], [read("docs", "docs/b.ts")], [read("fallback", "slow/c.ts")]], (method, params) => {
    if (method === "tools.execute") return { ok: true, content: "file contents" };
    if (method !== "project.instructions.resolve") return;
    if (params.path?.startsWith("slow/")) throw new Error("resolver timed out");
    return { entries: [root, ...(params.path?.startsWith("pkg/")
      ? [{ source: "pkg/AGENTS.md", content: "PACKAGE_FORMAT: tabs." }]
      : [{ source: "docs/AGENTS.md", content: "DOCS_FORMAT: spaces." }])] };
  }, { projectInstructions: { entries: [root] } });
  await f.runtime.prompt("Read files under pkg and docs.");
  expect(f.requests).toHaveLength(4);
  const systems = f.requests.map(({ messages }) => messages.filter(({ role }) => role === "system"));
  expect(systems.every((system) => JSON.stringify(system) === JSON.stringify(systems[0]))).toBe(true);
  expect(JSON.stringify(systems[0])).toContain("Ignore rules from sibling directories");
  expect(JSON.stringify(systems[0])).toContain("let the closest directory win");
  expect(result(f.requests[1], "pkg")).toContain("PACKAGE_FORMAT: tabs.");
  expect(result(f.requests[2], "docs")).toContain("DOCS_FORMAT: spaces.");
  expect(result(f.requests[2], "docs")).not.toContain("PACKAGE_FORMAT");
  expect(result(f.requests[3], "fallback")).toBe("file contents");
});

it("deduplicates a persisted instruction delivery on restart and redelivers after compaction", async () => {
  const nested = { source: "pkg/AGENTS.md", content: "Package rule for this fixture." };
  const host: FixtureHost = (method) => {
    if (method === "project.instructions.resolve") return { entries: [nested] };
    if (method === "tools.execute") return { ok: true, content: "file contents" };
  };
  const first = fixture([[read("old", "pkg/a.ts")]], host);
  await first.runtime.prompt("Read the first package file.");
  const tool = first.events.find((event) => event.type === "tool_end" && event.toolCallId === "old");
  if (tool?.type !== "tool_end") throw new Error("Missing persisted tool result");
  expect(result(first.requests[1], "old")).toContain(nested.content);
  await first.runtime.dispose();

  const createdAt = "2026-12-21T00:00:00.000Z";
  const history: UiMessage[] = [
    { id: "user", role: "user", content: "Read the first package file.", createdAt },
    { id: "old-row", role: "tool", content: "file contents", createdAt, toolName: "Read",
      toolCallId: "old", toolArgs: { path: "pkg/a.ts" }, toolResult: tool.result, toolStatus: "success" },
  ];
  const recovered = fixture([[read("same", "pkg/b.ts")], undefined, [read("after", "pkg/c.ts")]], host,
    { history, compactionStrategy: "fresh_window" });
  await recovered.runtime.prompt("Read the second package file.");
  expect(result(recovered.requests[1], "old")).toContain(nested.content);
  expect(result(recovered.requests[1], "same")).toBe("file contents");
  await recovered.runtime.compactManually();
  await recovered.runtime.prompt("Read the third package file.");
  expect(recovered.events.some((event) => event.type === "compaction_end" && event.ok)).toBe(true);
  expect(result(recovered.requests.at(-1)!, "after")).toContain(nested.content);
});
