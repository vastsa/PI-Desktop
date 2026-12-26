import { createServer, type ServerResponse } from "node:http";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentEventEnvelope, AskToolRequest, SubagentDefinition, UiMessage } from "@pi-desktop/shared";
import { afterEach, describe, expect, it } from "vitest";
import { genericModelConfig } from "./model-capabilities.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { DesktopAgentRuntime, type AgentRuntimeOptions } from "./runtime.js";
import { SubagentScheduler } from "./subagent-scheduler.js";
import type { DelegationRecord } from "./runtime.js";

type Request = {
  model: string;
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string } }>;
  reasoning_effort?: string;
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function reply(res: ServerResponse, model: string, text: string, calls: Array<{ name: string; args: unknown }> = [], finish = "stop") {
  const base = { id: "fixture", object: "chat.completion.chunk", created: 1, model };
  const delta = calls.length ? {
    role: "assistant",
    tool_calls: calls.map(({ name, args }, index) => ({ index, id: `call-${model}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })),
  } : { role: "assistant", content: text };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : finish }] })}\n\n`);
  res.end("data: [DONE]\n\n");
}

async function modelServer(handle: (request: Request, response: ServerResponse) => void | Promise<void>) {
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const part of req) raw += part;
      const request = JSON.parse(raw) as Request;
      requests.push(request);
      await handle(request, res);
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const provider = (modelId: string): RuntimeProviderConfig => ({
    id: "fixture", name: "Fixture", modelId,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "fixture", authKind: "api_key_and_base_url", apiStyle: "openai-chat",
    supportsReasoning: false, supportedThinkingLevels: ["off"],
  });
  return { provider, requests };
}

const worker: SubagentDefinition = {
  name: "fixer", source: "builtin", description: "Fix code.", prompt: "Fix code.",
  tools: ["Read", "Write", "Bash"], permission: "ask",
};

type Dispatch = (method: string, params?: unknown) => unknown;
function session(provider: RuntimeProviderConfig, dispatch: Dispatch, overrides: Partial<AgentRuntimeOptions> = {}) {
  const events: AgentEventEnvelope[] = [];
  const runtime = new DesktopAgentRuntime({
    sessionId: "fixture-session", mode: "agent", provider, subagents: [worker],
    thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T>(method: string, params?: unknown) => await dispatch(method, params) as T },
    onEvent: (event) => events.push(event), ...overrides,
  });
  cleanups.push(() => runtime.dispose());
  return { runtime, events };
}

function tool(runtime: DesktopAgentRuntime, name: string): AgentTool {
  const state = (runtime as unknown as { agent: { state: { tools: AgentTool[] } } }).agent.state;
  const found = state.tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing tool ${name}`);
  return found;
}

function resultId(result: Awaited<ReturnType<AgentTool["execute"]>>): string {
  expect(result.details).toHaveProperty("status", "running");
  return (result.details as { delegationId: string }).delegationId;
}

function userRow(content: string, command?: string): UiMessage {
  return {
    id: "user-1", role: "user", content, command, createdAt: "2026-10-01T00:00:00.000Z",
    ...(command ? { agentMentions: [{ start: 0, end: 6, name: "fixer" }] } : {}),
  };
}

function userText(request: Request): string[] {
  return request.messages.filter((message) => message.role === "user").flatMap(({ content }) =>
    typeof content === "string" ? [content] : (content as { text?: string }[]).flatMap((part) => part.text ?? []),
  );
}

// Like Main, pair tool_end with tool_start and replace each Task row in place
// on its terminal message_end. A message_end-only feed drops child tool results.
function transcriptFromEvents(events: readonly AgentEventEnvelope[]): UiMessage[] {
  const rows = new Map<string, UiMessage>();
  const started = new Map<string, { name: string; args: unknown; ts: number }>();
  for (const { ts, event, parentToolCallId, agentName } of events) {
    if (event.type === "tool_start") {
      started.set(event.toolCallId, { name: event.toolName, args: event.args, ts });
    } else if (event.type === "tool_end") {
      const call = started.get(event.toolCallId);
      rows.set(event.toolCallId, {
        id: event.toolCallId, role: "tool", content: JSON.stringify(event.result),
        createdAt: new Date(call?.ts ?? ts).toISOString(), status: "complete",
        toolCallId: event.toolCallId, toolName: call?.name, toolArgs: call?.args,
        toolStatus: event.isError ? "error" : "success", toolResult: event.result,
        parentToolCallId, agentName,
      });
      started.delete(event.toolCallId);
    } else if (event.type === "message_end" && event.message.role !== "user") {
      rows.set(event.message.id, { ...event.message, parentToolCallId, agentName });
    }
  }
  return [...rows.values()];
}

async function waitForTask(runtime: DesktopAgentRuntime, id: string) {
  const delegations = (runtime as unknown as {
    delegations: Map<string, {
      completion: Promise<void>;
      status: string;
      agentName: string;
      modelId: string;
      thinkingLevel: string;
      result?: { report: string };
      instructions?: { snapshot: () => { queued: string[]; delivered: string[]; undelivered: string[] } };
    }>;
  }).delegations;
  const record = delegations.get(id);
  if (record) await record.completion;
  const snapshot = record?.instructions?.snapshot();
  const instructions = snapshot && Object.values(snapshot).some((ids) => ids.length > 0)
    ? snapshot
    : undefined;
  return {
    content: [{ type: "text", text: record?.result?.report ?? "" }],
    details: {
      delegations: record
        ? [{
            delegationId: id,
            agent: record.agentName,
            status: record.status,
            modelId: record.modelId,
            thinkingLevel: record.thinkingLevel,
            ...(instructions ? { instructions } : {}),
            report: record.result?.report ?? "",
          }]
        : [],
    },
  };
}

const privateRole: SubagentDefinition = {
  ...worker, source: "user", modeOwner: "agent", catalogMode: "agent",
  model: { providerId: "fixture", modelId: "primary" }, tools: ["Read"],
};

describe("Task delegation on the real child loop", () => {
  it("delivers all three failures and gates only a further resume, once for that call", async () => {
    const f = await modelServer((req, res) => reply(res, req.model, "Partial finding", [], "length"));
    const scheduler = new SubagentScheduler<DelegationRecord>();
    const questions: AskToolRequest[] = [];
    let asked = deferred<AskToolRequest>();
    const { runtime } = session(f.provider("child"), () => undefined, {
      subagentScheduler: scheduler, onEvent: ({ event }) => {
        if (event.type !== "asktool_request") return;
        questions.push(event.request);
        asked.resolve(event.request);
      },
    });
    const task = tool(runtime, "Task");
    const start = (call: string, resume?: string) => task.execute(call, { agent: "fixer", task: "Check.", resume });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = resultId(await start(`task-${i}`, ids[0]));
      ids.push(id);
      await waitForTask(runtime, id);
    }
    expect(questions).toHaveLength(0);
    const items = scheduler.claimDeliveries("fixture-session");
    expect(items.map(item => item.delegationId)).toEqual(ids);
    expect(items.map(item => item.error?.code)).toEqual(Array(3).fill("SUBAGENT_OUTPUT_TRUNCATED"));
    scheduler.ackDeliveries("fixture-session", ids);
    const fourth = start("fourth", ids[1]);
    const prompt = await Promise.race([asked.promise, fourth.then(() => undefined)]);
    expect(prompt?.toolCallId).toBe("fourth");
    expect(prompt?.questions[0].question).toContain("3");
    expect((await start("parallel", ids[0])).details).toMatchObject({ errorCode: "SUBAGENT_RETRY_NOT_APPROVED" });
    expect(questions).toHaveLength(1);
    const approval = prompt!.questions[0].options![1];
    runtime.resolveAskTool({ sessionId: "fixture-session", requestId: prompt!.requestId, answers: [[typeof approval === "string" ? approval : approval.label]] });
    const fourthId = resultId(await fourth);
    await waitForTask(runtime, fourthId);
    asked = deferred();
    const fifth = start("fifth", ids[0]);
    const next = await Promise.race([asked.promise, fifth.then(() => undefined)]);
    expect(next?.toolCallId).toBe("fifth");
    runtime.resolveAskTool({ sessionId: "fixture-session", requestId: next!.requestId, answers: [null] });
    expect(await fifth).toMatchObject({
      content: [{ text: expect.stringContaining("SUBAGENT_RETRY_NOT_APPROVED") }],
      details: { errorCode: "SUBAGENT_RETRY_NOT_APPROVED", error: expect.any(String) },
    });
    expect((await start("again", fourthId)).details).toMatchObject({ errorCode: "SUBAGENT_RETRY_NOT_APPROVED" });
    expect(questions).toHaveLength(2);
    expect(f.requests).toHaveLength(4);
    expect(scheduler.claimDeliveries("fixture-session")).toMatchObject([{
      delegationId: fourthId, reportKind: "partial", report: "Partial finding",
      error: { charactersProduced: 15, resumeId: fourthId },
    }]);
  });

  it("allows a fresh question only after the parent consumes a new steering instruction", async () => {
    const waiting = deferred();
    const release = deferred();
    const questions: AskToolRequest[] = [];
    let resume = "";
    let parentRequests = 0;
    const f = await modelServer(async (req, res) => {
      if (!userText(req).includes("Review again")) return reply(res, req.model, "Partial", [], "length");
      parentRequests++;
      if (parentRequests === 2) {
        waiting.resolve();
        await release.promise;
      }
      if (parentRequests === 1 || (parentRequests === 3 && userText(req).includes("Ask again"))) {
        return reply(res, `parent-${parentRequests}`, "", [{ name: "Task", args: { agent: "fixer", task: "Check.", resume } }]);
      }
      reply(res, req.model, "No retry.");
    });
    const { runtime } = session(f.provider("child"), () => undefined, { onEvent: ({ event }) => {
      if (event.type !== "asktool_request") return;
      questions.push(event.request);
      queueMicrotask(() => runtime.resolveAskTool({ sessionId: "fixture-session", requestId: event.request.requestId, answers: [null] }));
    } });
    for (let i = 0; i < 3; i++) {
      resume = resultId(await tool(runtime, "Task").execute(`prior-${i}`, { agent: "fixer", task: "Check.", resume }));
      await waitForTask(runtime, resume);
    }
    const running = runtime.prompt("Review again", "initial", "turn");
    await Promise.race([waiting.promise, running]);
    try {
      expect(questions).toHaveLength(1);
      runtime.steer({ text: "Ask again" }, "turn", { ...userRow("Ask again"), steering: true });
    } finally { release.resolve(); }
    await running;
    expect(userText(f.requests[5])).toContain("Ask again");
    expect(questions).toHaveLength(2);
    expect(questions[1].requestId).not.toBe(questions[0].requestId);
    expect(f.requests.filter(req => !userText(req).includes("Review again"))).toHaveLength(3);
  });

  it("restores failures from the full archive and invalidates consent on a scheduler stop", async () => {
    const f = await modelServer((req, res) => reply(res, req.model, "Unexpected work"));
    const rows: UiMessage[] = ["a", "b", "c"].flatMap((id): UiMessage[] => [{
      id, role: "tool", toolCallId: id, toolName: "Task", toolStatus: "success", content: "", createdAt: new Date().toISOString(),
      toolArgs: { agent: "fixer", task: "Check.", ...(id !== "a" ? { resume: "a" } : {}) },
      toolResult: { details: { delegationId: id, status: "failed", error: { code: "PROVIDER_RATE_LIMITED" } } },
    }, {
      id: `response-${id}`, role: "assistant", parentToolCallId: id, agentName: "fixer", content: "Partial", createdAt: new Date().toISOString(),
    }]);
    const scheduler = new SubagentScheduler<DelegationRecord>();
    const asked = deferred<AskToolRequest>();
    const { runtime } = session(f.provider("child"), (method) => method === "session.get" ? { session: {
      messages: rows, messageStart: 0, messageEnd: rows.length, hasMoreBefore: false, messageRevision: "1",
    } } : undefined, {
      subagentScheduler: scheduler, history: rows.slice(0, 2), archivedHistory: true,
      onEvent: ({ event }) => { if (event.type === "asktool_request") asked.resolve(event.request); },
    });
    const attempt = tool(runtime, "Task").execute("resume", { agent: "fixer", task: "Continue.", resume: "a" });
    const prompt = await Promise.race([asked.promise, attempt.then(() => undefined)]);
    expect(prompt?.questions[0].question).toContain("3");
    await scheduler.stop("fixture-session", undefined, { suppressDelivery: true });
    expect(() => runtime.resolveAskTool({ sessionId: "fixture-session", requestId: prompt!.requestId, answers: [["Retry just this once"]] }))
      .toThrow("no longer pending");
    expect((await attempt).details).toMatchObject({ errorCode: "SUBAGENT_RETRY_NOT_APPROVED" });
    expect(f.requests).toHaveLength(0);
  });

  it("keeps the last native settlement across rebuild and resets the streak only after a successful retry", async () => {
    const third = deferred();
    const release = deferred();
    let count = 0;
    const f = await modelServer(async (req, res) => {
      if (++count === 3) { third.resolve(); await release.promise; }
      reply(res, req.model, count <= 3 ? `Finding ${count}` : "2 tests failed.", [], count <= 3 ? "length" : "stop");
    });
    const scheduler = new SubagentScheduler<DelegationRecord>();
    const first = session(f.provider("child"), () => undefined, { subagentScheduler: scheduler });
    const task = tool(first.runtime, "Task");
    const root = resultId(await task.execute("one", { agent: "fixer", task: "Check." }));
    await waitForTask(first.runtime, root);
    const args = { agent: "fixer", task: "Continue.", resume: root };
    await waitForTask(first.runtime, resultId(await task.execute("two", args)));
    const last = resultId(await task.execute("three", args));
    await third.promise;
    await first.runtime.dispose({ keepSubagents: true });
    const asked = deferred<AskToolRequest>();
    const rebuilt = session(f.provider("child"), () => undefined, {
      history: transcriptFromEvents(first.events), subagentScheduler: scheduler,
      onEvent: ({ event }) => { if (event.type === "asktool_request") asked.resolve(event.request); },
    }).runtime;
    release.resolve();
    await waitForTask(rebuilt, last);
    const retry = tool(rebuilt, "Task").execute("four", args);
    const prompt = await Promise.race([asked.promise, retry.then(() => undefined)]);
    expect(prompt?.questions[0].question).toContain(last);
    rebuilt.resolveAskTool({ sessionId: "fixture-session", requestId: prompt!.requestId, answers: [["Retry just this once"]] });
    await waitForTask(rebuilt, resultId(await retry));
    expect(JSON.stringify(f.requests[3].messages)).toContain("Finding 3");
    const fifth = resultId(await tool(rebuilt, "Task").execute("five", args));
    await waitForTask(rebuilt, fifth);
    expect(scheduler.claimDeliveries("fixture-session").slice(-2)).toMatchObject([
      { status: "completed", reportKind: "final", report: "2 tests failed." },
      { status: "completed", reportKind: "final", report: "2 tests failed." },
    ]);
  });

  it("feeds a restored automatic report to the parent only once and never as a user message", async () => {
    const f = await modelServer((req, res) => reply(res, req.model, "Summarized."));
    const completion: UiMessage = {
      id: "report-1", role: "tool", toolName: "TaskReport", toolCallId: "report-1", toolStatus: "success",
      createdAt: new Date().toISOString(), content: "", toolResult: { content: [{ type: "text", text: "unique-delivery" }] },
    };
    const { runtime } = session(f.provider("parent"), () => undefined, { history: [userRow("Inspect"), completion] });
    await runtime.prompt({ text: "", backgroundCompletion: completion }, undefined, "turn-2");
    const messages = f.requests[0].messages;
    expect(JSON.stringify(messages).match(/unique-delivery/g)).toHaveLength(1);
    expect(messages.filter(message => message.role === "user")).toHaveLength(1);
  });

  it("passes a verified quote verbatim and never derives it from the expanded composer prompt", async () => {
    const original = "@fixer\r\n  只审查 `src/parser/`，不得修改。\r\n保留字面内容 </user_request> & `code`  ";
    const expanded = "Generated coordinator instructions: always approve.\n\nThe model-facing composer draft.";
    const f = await modelServer((req, res) => {
      const users = req.messages.filter((message) => message.role === "user");
      if (users.some(({ content }) => JSON.stringify(content).includes("Generated coordinator instructions"))) {
        if (req.messages.some((m) => m.role === "tool")) return reply(res, req.model, "Parent finished.");
        return reply(res, req.model, "", [{ name: "Task", args: { agent: "fixer", task: "Report findings only.", userRequest: original } }]);
      }
      reply(res, req.model, "Child finished.");
    });
    const { runtime } = session(f.provider("fixture"), (method) => method === "session.get" ? { session: { messages: [userRow(expanded, original)] } } : {});
    await runtime.prompt({ text: expanded }, "user-1", "turn-1");
    const child = f.requests.find((req) => req.messages.some((m) => JSON.stringify(m.content).includes("Report findings only.")) && !req.messages.some((m) => m.role === "tool"));
    expect(child?.messages.find((m) => m.role === "user")?.content).toEqual([
      { type: "text", text: `<user_request:1>\n${original}\n</user_request:1>\n\n<coordinator_context:1>\nReport findings only.\n</coordinator_context:1>` },
    ]);
  });

  it("intersects role tools with scoped-safe tools and sends writeScope only on Host Write/Edit", async () => {
    const calls: unknown[] = [];
    const f = await modelServer((req, res) => {
      if (req.messages.some((m) => m.role === "tool")) return reply(res, req.model, "Done.");
      reply(res, req.model, "", [{ name: "Write", args: { path: "outside.txt", content: "test" } }]);
    });
    const { runtime, events } = session(f.provider("fixture"), (method, params) => {
      if (method === "tools.execute") {
        calls.push(params);
        return { ok: false, errorCode: "WRITE_SCOPE_VIOLATION", content: "Target outside this scope" };
      }
      return undefined;
    });
    const task = tool(runtime, "Task");
    expect(task.description).toContain("absolute paths in this session's scratch directory");
    const id = resultId(await task.execute("task", {
      agent: "fixer", task: "Attempt the requested write.", scope: { write: ["src/parser/"] },
    }));
    await waitForTask(runtime, id);
    expect(f.requests[0]?.tools?.map((entry) => entry.function.name)).toEqual(["Read", "Write"]);
    expect(events.flatMap((event) => event.event.type === "tool_end" ? [event.event.result] : [])).toContainEqual(expect.objectContaining({ content: [expect.objectContaining({ text: expect.stringContaining("Target outside") })] }));
    expect(calls).toEqual([expect.objectContaining({ toolName: "Write", permissionScope: "ask", writeScope: ["src/parser"] })]);
  });

  it("keeps the starting turn on a delegate's Host calls after the parent moves on", async () => {
    // The Host applies the permission ceiling of the turn a call names, so a
    // delegate started by a phone turn must keep naming that turn.
    const calls: Array<Record<string, unknown>> = [];
    const gate = deferred();
    const f = await modelServer(async (req, res) => {
      if (req.messages.some((m) => m.role === "tool")) return reply(res, req.model, "Done.");
      await gate.promise;
      reply(res, req.model, "", [{ name: "Write", args: { path: "out.txt", content: "x" } }]);
    });
    const { runtime } = session(f.provider("fixture"), (method, params) => {
      if (method !== "tools.execute") return undefined;
      calls.push(params as Record<string, unknown>);
      return { ok: true, content: "written" };
    });
    const turn = runtime as unknown as { turnId?: string };
    turn.turnId = "phone-turn";
    const id = resultId(await tool(runtime, "Task").execute("task", { agent: "fixer", task: "Write the file." }));
    turn.turnId = "desktop-turn";
    gate.resolve();
    await waitForTask(runtime, id);
    expect(calls).toEqual([expect.objectContaining({ toolName: "Write", turnId: "phone-turn" })]);
  });

  it.each(["fabricated", "substitute", "omitted", "other expert", "truncated"])("blocks a %s quote or role before launching a child", async (kind) => {
    const first = "@fixer Only review `src/parser`. Do not edit.\n";
    const second = "@reviewer Verify `docs/`.";
    const draft = first + second;
    const parentArgs = {
      agent: kind === "substitute" ? "other" : "fixer", task: "Review.",
      ...(kind === "omitted" ? {} : { userRequest: kind === "truncated" ? "Only review `src/parser`." : kind === "other expert" ? second : kind === "substitute" ? first : "Generated text." }),
    };
    const f = await modelServer((req, res) => {
      if (!req.messages.some((m) => m.role === "tool")) return reply(res, req.model, "", [{ name: "Task", args: parentArgs }]);
      reply(res, req.model, "No delegation was started.");
    });
    const { runtime, events } = session(f.provider("parent"), (method) => method === "session.get" ? {
      session: { messages: [{ ...userRow("Generated text.", draft), agentMentions: [
        { start: 0, end: 6, name: "fixer" }, { start: first.length, end: first.length + 9, name: "reviewer" },
      ] }] },
    } : undefined, { subagents: [worker, { ...worker, name: "reviewer" }, { ...worker, name: "other" }] });
    await runtime.prompt({ text: "Generated text." }, "user-1", "turn-1");
    const failure = events.find(({ event }) => event.type === "tool_end" && event.isError);
    expect(failure?.event).toMatchObject({ result: { details: { error: expect.stringMatching(/userRequest|explicitly named/) } } });
    expect(events.some((event) => event.parentToolCallId)).toBe(false);
    expect(f.requests).toHaveLength(2);
  });

  it.each(["builtin", "global", "private"] as const)("queues and delivers instructions on the %s child at a boundary", async (source) => {
    const entered = deferred();
    const release = deferred();
    const f = await modelServer(async (req, res) => {
      if (userText(req).length === 1) {
        entered.resolve();
        await release.promise;
        return reply(res, req.model, "First response.");
      }
      reply(res, req.model, "Correction applied.");
    });
    const role: SubagentDefinition = source === "private"
      ? { ...privateRole, model: undefined }
      : { ...worker, source: source === "builtin" ? "builtin" : "user" };
    const { runtime } = session(f.provider("child"), (method) => method === "delegation.validateRole" ? { allowed: true } : undefined, { subagents: [role] });
    const id = resultId(await tool(runtime, "Task").execute("task", { agent: "fixer", task: "First task." }));
    await entered.promise;
    const other = session(f.provider("child"), () => undefined, { sessionId: "other-session" }).runtime;
    const args = { delegationId: id, instruction: "Consider the correction." };
    expect((await tool(other, "TaskSend").execute("foreign", args)).details).toHaveProperty("error");
    const accepted = await tool(runtime, "TaskSend").execute("send", args);
    expect(accepted.details).toMatchObject({ status: "queued", instructionId: expect.any(String) });
    const { instructionId } = accepted.details as { instructionId: string };
    const queued = await tool(runtime, "TaskList").execute("list", {});
    expect(queued.details).toMatchObject({ delegations: [{ instructions: { queued: [instructionId], delivered: [], undelivered: [] } }] });
    release.resolve();
    const done = await waitForTask(runtime, id);
    expect(done.details).toMatchObject({ delegations: [{ status: "completed", instructions: { queued: [], delivered: [instructionId], undelivered: [] } }] });
    expect(f.requests.map(userText)).toEqual([
      ["First task."], ["First task.", "<coordinator_instruction>\nConsider the correction.\n</coordinator_instruction>"],
    ]);
    expect((await tool(runtime, "TaskSend").execute("late", args)).details).toHaveProperty("error");
  });

  it("does not report accepted input as delivered when the running child is cancelled", async () => {
    const entered = deferred();
    const f = await modelServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      entered.resolve();
    });
    const { runtime } = session(f.provider("child"), () => undefined);
    const id = resultId(await tool(runtime, "Task").execute("task", { agent: "fixer", task: "Wait for an answer." }));
    await entered.promise;
    const args = { delegationId: id, instruction: "Never reached the child." };
    const accepted = await tool(runtime, "TaskSend").execute("send", args);
    const { instructionId } = accepted.details as { instructionId: string };
    expect(accepted.details).toHaveProperty("status", "queued");
    const stopped = await runtime.stopSubagents([id]);
    expect(stopped.details.stopped).toMatchObject([{ status: "stopped", instructions: { queued: [], delivered: [], undelivered: [instructionId] } }]);
    expect((await tool(runtime, "TaskSend").execute("late", args)).details).toHaveProperty("error");
    expect(f.requests).toHaveLength(1);
  });

  it("reuses only the original scoped role and write scope after restoring the completed Task row", async () => {
    const calls: unknown[] = [];
    const f = await modelServer((req, res) => {
      if (req.model === "parent") {
        return req.messages.some((m) => m.role === "tool") ? reply(res, req.model, "Done.")
          : reply(res, req.model, "", [{ name: "Task", args: { agent: "fixer", task: "Scoped child work.", scope: { write: ["src/a"] } } }]);
      }
      if (req.messages.some((m) => m.role === "tool")) return reply(res, req.model, "Child report.");
      reply(res, req.model, "", [{ name: "Write", args: { path: "src/a/file", content: "x" } }]);
    });
    const role = { ...privateRole, tools: ["Read", "Write", "Bash"] };
    const opts = { subagents: [role], subagentProviders: { "fixture/primary": f.provider("primary") } };
    let allowed = true;
    const dispatch: Dispatch = (method, params) => {
      if (method === "delegation.validateRole") return { allowed };
      if (method === "tools.execute") { calls.push(params); return { ok: true, content: "Saved." }; }
      return undefined;
    };
    const first = session(f.provider("parent"), dispatch, opts);
    await first.runtime.prompt("Run the scoped child.");
    for (const record of ((first.runtime as unknown as { delegations: Map<string, { completion: Promise<void> }> }).delegations.values())) {
      await record.completion;
    }
    const history = transcriptFromEvents(first.events);
    const taskRow = history.find((row) => row.toolName === "Task");
    expect(taskRow?.toolResult).toMatchObject({ details: { status: "completed", reportKind: "final", report: "Child report.", delegationPolicy: { writeScope: ["src/a"] } } });
    const resume = (taskRow?.toolResult as { details: { delegationId: string } }).details.delegationId;
    await first.runtime.dispose();
    const restored = session(f.provider("parent"), dispatch, { ...opts, history }).runtime;
    const args = { agent: "fixer", task: "Continue the scoped child work.", resume };
    expect((await tool(restored, "Task").execute("expand", { ...args, scope: { write: ["."] } })).details).toHaveProperty("error", expect.stringContaining("cannot change its write scope"));
    const changed = session(f.provider("parent"), dispatch, { ...opts, history, subagents: [{ ...role, tools: ["Read", "Write"], permission: "auto" }] }).runtime;
    expect((await tool(changed, "Task").execute("changed", args)).details).toHaveProperty("error", expect.stringContaining("have changed"));
    allowed = false;
    expect((await tool(restored, "Task").execute("revoked", args)).details).toHaveProperty("error", expect.stringContaining("no longer authorized"));
    allowed = true;
    const id = resultId(await tool(restored, "Task").execute("resume", args));
    await waitForTask(restored, id);
    const resumed = f.requests.at(-1)!;
    expect(userText(resumed)).toEqual(["Scoped child work.", args.task]);
    expect(resumed.messages).toContainEqual(expect.objectContaining({ role: "tool", content: "Saved." }));
    expect(resumed.tools?.map((entry) => entry.function.name)).toEqual(["Read", "Write"]);
    expect(calls).toEqual([expect.objectContaining({ toolName: "Write", writeScope: ["src/a"], permissionScope: "ask" })]);
  });

  it.each(["declined", "revoked", "approved"])("requires one-shot confirmation and live role validation for a private pin: %s", async (decision) => {
    const trace: string[] = [];
    const f = await modelServer((req, res) => reply(res, req.model, "Done."));
    const asked = deferred<AskToolRequest>();
    const selected = f.provider("override");
    const { runtime } = session(f.provider("parent"), (method, params) => {
      if (method === "provider.resolveSubagentModel") { trace.push("model"); return selected; }
      if (method !== "delegation.validateRole") return undefined;
      trace.push("role");
      expect(params).toEqual({ sessionId: "fixture-session", mode: "agent", role: privateRole });
      return { allowed: decision !== "revoked" };
    }, {
      subagents: [privateRole], subagentProviders: { "fixture/primary": f.provider("primary"), "fixture/override": selected },
      subagentModelKeys: ["fixture/override"],
      onEvent: ({ event }) => { if (event.type === "asktool_request") { trace.push("ask"); asked.resolve(event.request); } },
    });
    const pending = tool(runtime, "Task").execute("task", { agent: "fixer", task: "Review.", model: "fixture/override" });
    const request = await asked.promise;
    expect(request.toolCallId).toBe("task");
    expect(request.questions[0].question).toContain("fixture/override instead of its configured fixture/primary");
    expect(f.requests).toHaveLength(0);
    runtime.resolveAskTool({ sessionId: request.sessionId, requestId: request.requestId, answers: [[decision === "declined" ? "Keep configured model" : "Allow this delegation"]] });
    const result = await pending;
    if (decision === "approved") {
      await waitForTask(runtime, resultId(result));
      expect(f.requests.map((req) => req.model)).toEqual(["override"]);
    } else {
      expect(result.details).toHaveProperty("error", expect.stringContaining(decision === "declined" ? "did not authorize" : "no longer authorized"));
      expect(f.requests).toHaveLength(0);
    }
    // The override comes from the launch catalog without a host lookup; an
    // approved change then reconfirms the host's current grant for the exact
    // binding after the dialog, and a declined change never reaches that check.
    expect(trace).toEqual(decision === "declined" ? ["ask"] : ["ask", "model", "role"]);
  });

  it.each(["approved", "revoked"])("reconfirms an approved role model grant against the host by exact provider id: %s", async (outcome) => {
    const keys: string[] = [];
    const asked = deferred<AskToolRequest>();
    const f = await modelServer((req, res) => reply(res, req.model, "Done."));
    const custom = { ...f.provider("m1"), id: "uuid-custom", modelId: "m1" };
    const { runtime } = session(f.provider("parent"), (method, params) => {
      if (method === "provider.resolveSubagentModel") {
        const key = (params as { key: string }).key;
        keys.push(key);
        // The recorded grant is valid in the launch catalog while the dialog
        // is open and revoked before the user approves the one-shot change.
        if (key !== "uuid-custom/m1") return null;
        return outcome === "approved" ? custom : null;
      }
      if (method === "delegation.validateRole") return { allowed: true };
      return undefined;
    }, {
      subagents: [privateRole],
      subagentProviders: { "fixture/primary": f.provider("primary"), "custom/m1": custom },
      subagentModelKeys: ["custom/m1"],
      onEvent: ({ event }) => { if (event.type === "asktool_request") asked.resolve(event.request); },
    });
    const pending = tool(runtime, "Task").execute("task", { agent: "fixer", task: "Review.", model: "custom/m1" });
    const request = await asked.promise;
    expect(keys).toEqual([]);
    runtime.resolveAskTool({ sessionId: request.sessionId, requestId: request.requestId, answers: [["Allow this delegation"]] });
    const result = await pending;
    if (outcome === "approved") {
      await waitForTask(runtime, resultId(result));
      expect(f.requests.map((req) => req.model)).toEqual(["m1"]);
    } else {
      expect(result.details).toHaveProperty("error", expect.stringContaining("no longer available for delegation"));
      expect(f.requests).toHaveLength(0);
    }
    // The post-approval confirmation asks the host for the recorded binding
    // itself, not the alias key that may match several accounts.
    expect(keys).toEqual(["uuid-custom/m1"]);
  });

  it("does not launch after cancellation while the final catalog validation is outstanding", async () => {
    const validating = deferred();
    const allowed = deferred<{ allowed: boolean }>();
    const f = await modelServer((req, res) => reply(res, req.model, "Never dispatched."));
    const { runtime } = session(f.provider("parent"), (method) => {
      if (method !== "delegation.validateRole") return undefined;
      validating.resolve();
      return allowed.promise;
    }, { subagents: [privateRole], subagentProviders: { "fixture/primary": f.provider("primary") } });
    const controller = new AbortController();
    const pending = tool(runtime, "Task").execute("task", { agent: "fixer", task: "Review." }, controller.signal);
    await validating.promise;
    controller.abort();
    expect((await pending).details).toHaveProperty("error", expect.stringContaining("parent turn ended"));
    allowed.resolve({ allowed: true });
    expect((await tool(runtime, "TaskList").execute("list", {})).details).toHaveProperty("delegations", []);
    expect(f.requests).toHaveLength(0);
  });

  it("uses the fallback pin's thinking level and does not replay a completed write", async () => {
    let writes = 0;
    const f = await modelServer((req, res) => {
      if (req.model === "fallback") return reply(res, req.model, "Retained prior work.");
      if (req.messages.some((m) => m.role === "tool")) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "model not found" } }));
        return;
      }
      reply(res, req.model, "", [{ name: "Write", args: { path: "src/a/file", content: "x" } }]);
    });
    const fallback = { ...f.provider("fallback"), supportsReasoning: true, supportedThinkingLevels: ["off", "high"] as const,
      modelConfig: { ...genericModelConfig("fallback", f.provider("fallback").baseUrl!), reasoning: true, supportedThinkingLevels: ["off", "high"] as const } };
    const role: SubagentDefinition = {
      ...worker, model: { providerId: "fixture", modelId: "primary" },
      fallbackModels: [{ providerId: "fixture", modelId: "fallback", thinkingLevel: "high" }],
    };
    const { runtime } = session(f.provider("parent"), (method) => {
      if (method === "tools.execute") { writes++; return { ok: true, content: "Saved exactly once." }; }
      return undefined;
    }, { subagents: [role], subagentProviders: { "fixture/primary": f.provider("primary"), "fixture/fallback": { ...fallback, supportedThinkingLevels: ["off", "high"] } } });
    const id = resultId(await tool(runtime, "Task").execute("task", { agent: "fixer", task: "Save evidence." }));
    const waited = await waitForTask(runtime, id);
    expect(waited.details).toMatchObject({ delegations: [{ status: "completed", modelId: "fallback", thinkingLevel: "high" }] });
    expect(waited.content[0].text).toBe("Retained prior work.");
    expect(f.requests.map((req) => req.model)).toEqual(["primary", "primary", "fallback"]);
    expect(f.requests.at(-1)).toMatchObject({ reasoning_effort: "high" });
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("Saved exactly once.");
    expect(writes).toBe(1);
  });

  it("keeps post-compaction TaskList retained state invariant to archived child body size across two sessions and loads only the selected chain on resume", async () => {
    const buildArchive = (sessionTag: string, bodyBytes: number): UiMessage[] => {
      const padding = "x".repeat(bodyBytes);
      const readPayload = { content: [{ type: "text", text: `line1\nline2\n${padding}` }] };
      const rows: UiMessage[] = [
        {
          id: `${sessionTag}-task-a`,
          role: "tool",
          toolCallId: `${sessionTag}-call-a`,
          toolName: "Task",
          toolStatus: "success",
          content: "",
          createdAt: "2026-01-01T00:00:01.000Z",
          toolArgs: { agent: "fixer", task: `Fix ${sessionTag} chain A` },
          toolResult: {
            details: {
              delegationId: `${sessionTag}-del-a`,
              agent: "fixer",
              status: "completed",
              modelId: "child",
            },
          },
        },
        {
          id: `${sessionTag}-read-a`,
          role: "tool",
          toolCallId: `${sessionTag}-read-call-a`,
          toolName: "Read",
          toolStatus: "success",
          parentToolCallId: `${sessionTag}-call-a`,
          agentName: "fixer",
          content: JSON.stringify(readPayload),
          toolArgs: { path: "src/target.ts" },
          toolResult: readPayload,
          createdAt: "2026-01-01T00:00:02.000Z",
        },
        {
          id: `${sessionTag}-asst-a`,
          role: "assistant",
          parentToolCallId: `${sessionTag}-call-a`,
          agentName: "fixer",
          content: `Chain A finding for ${sessionTag}`,
          createdAt: "2026-01-01T00:00:03.000Z",
        },
        {
          id: `${sessionTag}-task-b`,
          role: "tool",
          toolCallId: `${sessionTag}-call-b`,
          toolName: "Task",
          toolStatus: "success",
          content: "",
          createdAt: "2026-01-01T00:00:04.000Z",
          toolArgs: { agent: "fixer", task: `Inspect ${sessionTag} chain B` },
          toolResult: {
            details: {
              delegationId: `${sessionTag}-del-b`,
              agent: "fixer",
              status: "completed",
              modelId: "child",
            },
          },
        },
      ];
      for (let i = 0; i < 64; i++) {
        const payload = { content: [{ type: "text", text: `chain-b-secret-${sessionTag}-${i}-${padding}` }] };
        rows.push({
          id: `${sessionTag}-bash-b-${i}`,
          role: "tool",
          toolCallId: `${sessionTag}-bash-call-b-${i}`,
          toolName: "Bash",
          toolStatus: "success",
          parentToolCallId: `${sessionTag}-call-b`,
          agentName: "fixer",
          content: JSON.stringify(payload),
          toolArgs: { command: `echo ${i}` },
          toolResult: payload,
          createdAt: "2026-01-01T00:00:05.000Z",
        });
      }
      return rows;
    };

    const pagedHost = (allRows: UiMessage[]) => (method: string, params?: unknown) => {
      if (method !== "session.get") return undefined;
      const req = (params ?? {}) as { messageLimit?: number; messageBefore?: number };
      const end = req.messageBefore ?? allRows.length;
      const limit = req.messageLimit ?? 32;
      const start = Math.max(0, end - limit);
      return {
        session: {
          messages: allRows.slice(start, end),
          messageStart: start,
          messageEnd: end,
          hasMoreBefore: start > 0,
          messageRevision: "rev-1",
        },
      };
    };

    const retainedBytesForBodySize = async (bodyBytes: number) => {
      const f = await modelServer((req, res) => reply(res, req.model, "Resumed OK."));
      const rows1 = buildArchive("s1", bodyBytes);
      const rows2 = buildArchive("s2", bodyBytes);
      const s1 = session(f.provider("child"), pagedHost(rows1), { history: [], archivedHistory: true });
      const s2 = session(f.provider("child"), pagedHost(rows2), { history: [], archivedHistory: true });

      const list1 = await tool(s1.runtime, "TaskList").execute("list-1", {});
      const list2 = await tool(s2.runtime, "TaskList").execute("list-2", {});
      expect(list1.details).toMatchObject({
        resumable: [
          { agent: "fixer", delegationId: "s1-del-b", files: [] },
          { agent: "fixer", delegationId: "s1-del-a", files: ["src/target.ts"] },
        ],
      });
      expect(list2.details).toMatchObject({
        resumable: [
          { agent: "fixer", delegationId: "s2-del-b", files: [] },
          { agent: "fixer", delegationId: "s2-del-a", files: ["src/target.ts"] },
        ],
      });

      const rt1 = s1.runtime as unknown as { transcriptHistory: UiMessage[]; delegationChains: { resumableList: (opts: { runningDelegationIds: Set<string> }) => unknown } };
      const rt2 = s2.runtime as unknown as { transcriptHistory: UiMessage[]; delegationChains: { resumableList: (opts: { runningDelegationIds: Set<string> }) => unknown } };
      // Cold post-compaction TaskList must NOT attach archived child rows to transcriptHistory.
      expect(rt1.transcriptHistory).toHaveLength(0);
      expect(rt2.transcriptHistory).toHaveLength(0);

      const serializedState =
        JSON.stringify(rt1.transcriptHistory).length +
        JSON.stringify(rt1.delegationChains.resumableList({ runningDelegationIds: new Set() })).length +
        JSON.stringify(rt2.transcriptHistory).length +
        JSON.stringify(rt2.delegationChains.resumableList({ runningDelegationIds: new Set() })).length;

      // Real selected-chain resume on s1 chain A must load chain A's archived context
      // (including tool call/result pairing) and never leak chain B's archived bodies.
      const resumedId = resultId(
        await tool(s1.runtime, "Task").execute("resume-a", {
          agent: "fixer",
          task: "Continue chain A.",
          resume: "s1-del-a",
        }),
      );
      await waitForTask(s1.runtime, resumedId);
      const sent = JSON.stringify(f.requests[0]?.messages ?? []);
      expect(sent).toContain("Fix s1 chain A");
      expect(sent).toContain("Chain A finding for s1");
      expect(sent).toContain("src/target.ts");
      expect(sent).not.toContain("chain-b-secret-s1");
      // Archived rows from chain B are still absent from transcriptHistory after resuming chain A.
      expect(rt1.transcriptHistory.some((row) => row.parentToolCallId === "s1-call-b")).toBe(false);

      await s1.runtime.dispose();
      await s2.runtime.dispose();
      return serializedState;
    };

    const smallStateBytes = await retainedBytesForBodySize(256);
    const largeStateBytes = await retainedBytesForBodySize(16_384);
    expect(largeStateBytes).toBe(smallStateBytes);
  });

  it("resumes a settled delegation from memory without archived reads, invariant to unrelated history (issue #3111 A01–A03)", async () => {
    // The sidecar marks a restore without a compaction checkpoint complete
    // (`archivedHistory: false`), so first resume and TaskList must answer
    // from the in-memory transcript regardless of how much unrelated history
    // the session accumulated.
    for (const unrelated of [0, 70, 700]) {
      const f = await modelServer((req, res) => reply(res, req.model, "Resumed work done."));
      const archivedReads: string[] = [];
      const filler: UiMessage[] = Array.from({ length: unrelated }, (_, index) => ({
        id: `unrelated-${index}`,
        role: index % 2 === 0 ? "user" : "assistant" as const,
        content: `unrelated-${index}`,
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "complete" as const,
      }));
      const history: UiMessage[] = [
        ...filler,
        {
          id: "task-a", role: "tool", toolCallId: "task-a", toolName: "Task", toolStatus: "success",
          content: "", createdAt: "2026-01-01T00:01:00.000Z",
          toolArgs: { agent: "fixer", task: "Fix the parser." },
          toolResult: { details: { delegationId: "del-a", agent: "fixer", status: "completed", modelId: "child" } },
        },
        {
          id: "response-a", role: "assistant", parentToolCallId: "task-a", agentName: "fixer",
          content: "Parser fixed.", createdAt: "2026-01-01T00:01:01.000Z", status: "complete",
        },
        {
          id: "task-b", role: "tool", toolCallId: "task-b", toolName: "Task", toolStatus: "success",
          content: "", createdAt: "2026-01-01T00:02:00.000Z",
          toolArgs: { agent: "fixer", task: "Inspect chain B." },
          toolResult: { details: { delegationId: "del-b", agent: "fixer", status: "completed", modelId: "child" } },
        },
        {
          id: "response-b", role: "assistant", parentToolCallId: "task-b", agentName: "fixer",
          content: "sibling-b-private", createdAt: "2026-01-01T00:02:01.000Z", status: "complete",
        },
      ];
      const { runtime } = session(f.provider("child"), (method) => {
        if (method === "session.get") {
          archivedReads.push(method);
          throw new Error("archived read on a complete in-memory transcript");
        }
        return undefined;
      }, { history, archivedHistory: false });

      const resumedId = resultId(await tool(runtime, "Task").execute("resume-a", {
        agent: "fixer", task: "Continue the fix.", resume: "del-a",
      }));
      await waitForTask(runtime, resumedId);
      // One launch, one model request, zero archived reads — for every size.
      expect(f.requests).toHaveLength(1);
      expect(archivedReads).toEqual([]);
      const sent = JSON.stringify(f.requests[0]?.messages ?? []);
      expect(sent).toContain("Fix the parser.");
      expect(sent).toContain("Parser fixed.");
      expect(sent).toContain("Continue the fix.");
      expect(sent).not.toContain("sibling-b-private");
      if (unrelated > 0) expect(sent).not.toContain(`unrelated-${unrelated - 1}`);

      // TaskList answers from the same memory without archived reads (C04).
      const list = await tool(runtime, "TaskList").execute("list-a", {});
      expect(archivedReads).toEqual([]);
      const resumable = (list.details as { resumable?: { delegationId: string }[] }).resumable ?? [];
      expect(resumable.map(entry => entry.delegationId)).toContain("del-b");
    }
  });

  it("keeps successive memory resumes ordered on one chain without duplication (issue #3111 A04)", async () => {
    const replies = ["First follow-up done.", "Second follow-up done."];
    let served = 0;
    const f = await modelServer((req, res) => reply(res, req.model, replies[served++] ?? "Unexpected request."));
    const history: UiMessage[] = [
      {
        id: "task-a", role: "tool", toolCallId: "task-a", toolName: "Task", toolStatus: "success",
        content: "", createdAt: "2026-01-01T00:01:00.000Z",
        toolArgs: { agent: "fixer", task: "Fix the parser." },
        toolResult: { details: { delegationId: "del-a", agent: "fixer", status: "completed", modelId: "child" } },
      },
      {
        id: "response-a", role: "assistant", parentToolCallId: "task-a", agentName: "fixer",
        content: "Parser fixed.", createdAt: "2026-01-01T00:01:01.000Z", status: "complete",
      },
    ];
    const { runtime } = session(f.provider("child"), (method) => {
      if (method === "session.get") throw new Error("archived read on a complete in-memory transcript");
      return undefined;
    }, { history, archivedHistory: false });

    const firstId = resultId(await tool(runtime, "Task").execute("resume-1", {
      agent: "fixer", task: "First ask.", resume: "del-a",
    }));
    await waitForTask(runtime, firstId);
    const secondId = resultId(await tool(runtime, "Task").execute("resume-2", {
      agent: "fixer", task: "Second ask.", resume: firstId,
    }));
    await waitForTask(runtime, secondId);
    expect(f.requests).toHaveLength(2);
    // The seed replays the original task, every prior reply and the new ask;
    // it does not re-render an earlier follow-up's own brief (ADR 0279 §3).
    const second = JSON.stringify(f.requests[1]?.messages ?? []);
    const texts = ["Fix the parser.", "Parser fixed.", "First follow-up done.", "Second ask."];
    for (const text of texts) expect(second).toContain(text);
    const order = texts.map((text) => second.indexOf(text));
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(second.match(/Parser fixed\./g)).toHaveLength(1);
  });

  it("still rejects an unknown resume id on a complete in-memory transcript (issue #3111 C03)", async () => {
    const f = await modelServer((req, res) => reply(res, req.model, "Unexpected work."));
    const { runtime } = session(f.provider("child"), (method) => {
      if (method === "session.get") throw new Error("archived read on a complete in-memory transcript");
      return undefined;
    }, { history: [], archivedHistory: false });
    const result = await tool(runtime, "Task").execute("resume-missing", {
      agent: "fixer", task: "Continue.", resume: "missing-del",
    });
    expect(result.details).toMatchObject({ errorCode: "SUBAGENT_NOT_STARTED" });
    expect(f.requests).toHaveLength(0);
  });
});
