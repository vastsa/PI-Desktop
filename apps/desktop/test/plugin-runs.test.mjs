import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuns } = await import("../electron/main/plugin-runs.ts");
const { createPluginRunService } = await import("../electron/main/plugin-agent-run.ts");

const input = { modelKey: "test/model", messages: [{ role: "user", content: "document" }] };
const answer = { text: "answer", stopReason: "completed", turns: 1, toolCalls: 0,
  usage: { inputTokens: 1, outputTokens: 2, incomplete: true } };
function fixture() {
  const grants = new Set(["agent.run"]);
  const registry = new Map();
  const audit = [];
  const gateway = { active: () => true, scoped: () => true, declaredLow: () => false,
    granted: key => grants.has(key), lookup: name => registry.get(name), audit: row => audit.push(row) };
  const runs = new PluginRuns();
  const owner = {};
  const start = (extra, service = async () => answer) => runs.start(owner, "test", { ...input, ...extra }, service, gateway);
  const control = (action, runId, extra = {}) => runs.start(owner, "test", { action, runId, ...extra }, assert.fail, gateway);
  return { start, control, grants, registry, gateway, audit, cancel: () => runs.cancel(owner) };
}

test("headless admission rejects escalation, implicit context and invalid budgets", async () => {
  const { start, grants, gateway } = fixture();
  for (const extra of [{ maxTurns: 33 }, { timeoutMs: 0 }, { messages: [] }, { cacheKey: " " },
    { includeSessionContext: true }, { tools: ["Read", "Read"] }, { messages: [{ role: "system", content: "bad" }] }]) {
    await assert.rejects(start(extra), { code: "INVALID_ARGUMENT" });
  }
  for (const extra of [{ tools: ["Bash"] }, { tools: ["asktool"] }, { keepTemporaryChat: true }]) {
    await assert.rejects(start(extra), { code: "PERMISSION_DENIED" });
  }
  gateway.active = () => false;
  await assert.rejects(start({}), { code: "PERMISSION_DENIED" });
  gateway.active = () => true;
  grants.delete("agent.run"); grants.add("agent.complete");
  await assert.rejects(start({}), { code: "PERMISSION_DENIED" });
});

test("background tools require the same owner, registration, transport and live grants", async () => {
  const { start, registry, grants, gateway } = fixture();
  const tool = { pluginId: "test", schema: { type: "object" }, risk: "medium", execute: async () => "ok" };
  const extra = { tools: ["lookup"] };
  registry.set("lookup", tool);
  grants.add("agent.tool.register");
  await assert.rejects(start(extra), { code: "PERMISSION_DENIED" });
  tool.mcpPermission = "mcp.server.remote";
  grants.add(tool.mcpPermission);
  await assert.rejects(start(extra), { code: "PERMISSION_DENIED" });
  grants.add("agent.run.mcp");
  const invoke = action => start(extra, async ({ external }) => {
    action();
    return { ...answer, text: await external[0].execute({}) };
  });
  assert.equal((await invoke(() => {})).text, "ok");
  assert.equal((await invoke(() => grants.delete(tool.mcpPermission))).stopReason, "denied");
  delete tool.mcpPermission;
  tool.risk = "low";
  await assert.rejects(start(extra), { code: "PERMISSION_DENIED" });
  grants.add("agent.run.tools");
  await assert.rejects(start(extra), { code: "PERMISSION_DENIED" });
  gateway.declaredLow = () => true;
  assert.equal((await invoke(() => registry.set("lookup", { ...tool, pluginId: "other" }))).stopReason, "denied");
  await assert.rejects(start(extra), { code: "PERMISSION_DENIED" });
});

test("managed tools keep the run agent and use the call ID outside model arguments", async () => {
  const { start, registry, grants, gateway } = fixture();
  grants.add("agent.tool.register");
  grants.add("agent.run.tools");
  gateway.declaredLow = () => true;
  let context;
  registry.set("lookup", { pluginId: "test", name: "lookup", schema: { type: "object" }, risk: "low",
    execute: async (_args, ctx) => { context = ctx; return "ok"; } });
  const host = { call: async () => ({ token: "fixture" }) };
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, assert.fail, async ({ tools }) => {
    const text = await tools[0].execute({ agentId: "spoof", agentRole: "spoof", toolCallId: "spoof" }, "call_a");
    return { ...answer, text };
  });
  const result = await start({ agentId: "managed", tools: ["lookup"] }, service);
  assert.equal(result.text, "ok");
  assert.equal(context.runId, result.runId);
  assert.equal(context.agentId, "managed");
  assert.equal(context.agentRole, undefined);
  assert.equal(context.toolCallId, "call_a");
});

test("timeouts, unloading and concurrency are scoped to a plugin generation", async () => {
  const { start, cancel } = fixture();
  const wait = ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const a = start({}, wait);
  const b = start({}, wait);
  const third = await start({ background: true });
  assert.equal(third.state, "queued");
  cancel();
  assert.deepEqual((await Promise.all([a, b])).map(x => x.stopReason), ["cancelled", "cancelled"]);
  assert.equal((await start({ timeoutMs: 1 }, wait)).stopReason, "timeout");
});

test("save failure preserves the paid result, never repeats inference and still releases the run", async () => {
  const { start, grants, audit } = fixture();
  grants.add("session.import");
  const calls = [];
  const host = { call: async method => {
    calls.push(method);
    if (method === "pluginAgent.save") throw new Error("storage details");
    return { token: "private" };
  } };
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, assert.fail, async request => {
    calls.push("infer");
    assert.equal(request.maxTurns, 8);
    assert.deepEqual(request.tools, []);
    return answer;
  });
  const result = await start({ keepTemporaryChat: true, cacheKey: "private" }, service);
  assert.equal(result.text, "answer");
  assert.equal(result.saveError, "SAVE_FAILED");
  assert.deepEqual(calls, ["settings.get", "pluginAgent.begin", "infer", "pluginAgent.save", "pluginAgent.end"]);
  assert.doesNotMatch(JSON.stringify(audit), /document|private|storage details/);
});

for (const errorCode of ["PERMISSION_DENIED", "HOST_RPC_TIMEOUT", "INTERNAL"]) {
  test(`host checks preserve explicit denial versus transport failure: ${errorCode}`, async () => {
    const { start } = fixture();
    const failure = Object.assign(new Error("private host detail"), { code: 1003, errorCode });
    const host = { call: async method => {
      if (method === "pluginAgent.check") throw failure;
      return { token: "ok" };
    } };
    const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
      resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
    }, assert.fail, async request => {
      for (const check of [request.beforeTurn, request.beforeRetry]) {
        await assert.rejects(check(), { code: errorCode === "PERMISSION_DENIED" ? "DENIED" : "HOST_CHECK_FAILED" });
      }
      return answer;
    });
    assert.equal((await start({}, service)).stopReason, "completed");
  });
}

test("file recovery distinguishes oversized reads from exhausted grants and uncertain writes", async () => {
  const { start } = fixture();
  let failure;
  const host = { call: async method => {
    if (method === "pluginAgent.execute") throw failure;
    return { token: "ok" };
  } };
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, assert.fail, async ({ tools }) => {
    const [read, write] = tools;
    failure = Object.assign(new Error("LIMIT_EXCEEDED: file exceeds the tool byte limit"), { errorCode: "LIMIT_EXCEEDED" });
    await assert.rejects(read.execute({ path: "large" }), { recoverableCode: "RESULT_TOO_LARGE" });
    failure = Object.assign(new Error("LIMIT_EXCEEDED: plugin agent file call limit reached"), { errorCode: "LIMIT_EXCEEDED" });
    await assert.rejects(read.execute({ path: "small" }), error => error === failure);
    failure = Object.assign(new Error("unconfirmed"), { errorCode: "NOT_FOUND" });
    await assert.rejects(write.execute({ path: "out", content: "x" }), error => error === failure);
    return answer;
  });
  assert.equal((await start({ tools: ["Read", "Write"] }, service)).stopReason, "completed");
});

test("stop during release cannot cancel a confirmed save", async () => {
  const { start, grants, control } = fixture();
  grants.add("session.import");
  const releasing = Promise.withResolvers();
  const released = Promise.withResolvers();
  const host = { call: async (method, params) => {
    if (method === "pluginAgent.save") return { sessionId: "saved" };
    if (method === "pluginAgent.end") { releasing.resolve(params.runId); await released.promise; }
    return { token: "ok" };
  } };
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, () => {}, async () => answer);
  const pending = start({ keepTemporaryChat: true }, service);
  try { await control("stop", await releasing.promise); } finally { released.resolve(); }
  const result = await pending;
  assert.equal(result.stopReason, "completed");
  assert.equal(result.sessionId, "saved");
  assert.equal(result.saveError, undefined);
});

test("a late host grant is reclaimed without starting inference after cancellation", async () => {
  const { start, cancel } = fixture();
  const started = Promise.withResolvers();
  const granted = Promise.withResolvers();
  const released = Promise.withResolvers();
  const host = { call: async (method, params) => {
    if (method === "pluginAgent.begin") { started.resolve(); return granted.promise; }
    if (method === "pluginAgent.end") released.resolve(params.token);
    return {};
  } };
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, assert.fail, assert.fail);
  const pending = start({}, service);
  await started.promise;
  cancel();
  assert.equal((await pending).stopReason, "cancelled");
  granted.resolve({ token: "late" });
  assert.equal(await released.promise, "late");
});

test("a cleanup failure cannot erase a completed answer or usage", async () => {
  const { start, audit } = fixture();
  const host = { call: async method => {
    if (method === "pluginAgent.end") throw new Error("host stopped");
    return { token: "test" };
  } };
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, assert.fail, async () => answer);
  const result = await start({}, service);
  assert.equal(result.text, "answer");
  assert.equal(result.usage.inputTokens, 1);
  assert.ok(audit.some(entry => entry.errorCode === "CLEANUP_FAILED"));
});

test("MCP rechecks the background grant after reconnecting, before sending", async () => {
  const { start, grants, registry } = fixture();
  grants.add("mcp.server.remote");
  grants.add("agent.run.mcp");
  let sent = false;
  registry.set("lookup", { pluginId: "test", mcpPermission: "mcp.server.remote", schema: { type: "object" },
    execute: async (_, context) => {
      grants.delete("agent.run.mcp");
      context.beforeDispatch();
      sent = true;
    },
  });
  const result = await start({ tools: ["lookup"] }, async ({ external }) => {
    await external[0].execute({});
    return answer;
  });
  assert.equal(result.stopReason, "denied");
  assert.equal(sent, false);
});

test("controls target one generation; pause, send, resume and FIFO release are independent", async () => {
  const { start, control, gateway } = fixture();
  const events = [];
  gateway.emit = event => events.push(event);
  const release = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const started = Promise.withResolvers();
  const a = await start({ agentId: "a", background: true }, async channel => {
    await release.promise;
    delivered.resolve(await channel.beforeTurn());
    channel.dispatched(1);
    return { ...answer, runId: channel.runId };
  });
  const b = await start({ agentId: "b", background: true }, async ({ signal }) => {
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return answer;
  });
  const c = await start({ agentId: "c", background: true }, async channel => { started.resolve(channel.runId); return answer; });
  assert.equal(c.state, "queued");
  assert.equal((await control("pause", a.runId)).state, "paused");
  release.resolve();
  await control("send", a.runId, { messages: [{ role: "user", content: "only A" }] });
  await assert.rejects(fixture().control("stop", a.runId), { code: "NOT_FOUND" });
  await control("stop", b.runId);
  assert.equal(await started.promise, c.runId);
  assert.equal((await control("status", b.runId)).result.stopReason, "cancelled");
  assert.equal((await control("resume", a.runId)).state, "running");
  assert.deepEqual(await delivered.promise, ["only A"]);
  assert.ok(events.some(event => event.runId === c.runId && event.state === "running"));
});

test("send acknowledges only its own messages and dispatch confirms only the staged batch", async () => {
  const { start, control } = fixture();
  const sent = (...texts) => ({ messages: texts.map(content => ({ role: "user", content })) });
  let lateIds;
  const pending = start({ maxTurns: 2 }, async channel => {
    const send = (...texts) => control("send", channel.runId, sent(...texts));
    assert.deepEqual(await channel.beforeTurn(), []);
    channel.dispatched(1);
    const { acceptedMessageIds } = await send("delivered on turn 2");
    assert.equal(acceptedMessageIds.length, 1);
    assert.equal(typeof acceptedMessageIds[0], "string");
    assert.equal((await control("status", channel.runId)).acceptedMessageIds, undefined);
    assert.deepEqual(await channel.beforeTurn(), ["delivered on turn 2"]);
    ({ acceptedMessageIds: lateIds } = await send("too late for the staged turn", "also too late"));
    assert.equal(lateIds.length, 2);
    assert.equal(new Set([...acceptedMessageIds, ...lateIds]).size, 3);
    channel.dispatched(2);
    await assert.rejects(send("no turn left"), { code: "CONFLICT" });
    return { ...answer, runId: channel.runId, turns: 2 };
  });
  const result = await pending;
  assert.equal(result.pendingMessageCount, 2);
  assert.deepEqual(result.undeliveredMessageIds, lateIds);
  assert.equal(result.stopReason, "completed");
  await assert.rejects(control("pause", result.runId), { code: "CONFLICT" });
});

for (const priorAbort of [undefined, "cancelled", "timeout"]) test(`cleanup ignores late controls and preserves the execution outcome (prior abort: ${priorAbort ?? "none"})`, async () => {
  const { start, control, gateway } = fixture();
  const ready = Promise.withResolvers();
  const run = Promise.withResolvers();
  const cleaning = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const finished = Promise.withResolvers();
  gateway.emit = event => { if (event.state === "finished") finished.resolve(); };
  const { runId } = await start({ background: true, ...(priorAbort === "timeout" && { timeoutMs: 1 }) }, async channel => {
    ready.resolve(channel);
    try {
      await run.promise;
      throw new Error("private setup details");
    } finally {
      cleaning.resolve();
      channel.cleaning();
      await cleanup.promise;
    }
  });
  const channel = await ready.promise;
  try {
    if (priorAbort === "cancelled") await control("stop", runId);
    if (priorAbort === "timeout" && !channel.signal.aborted) {
      await new Promise(resolve => channel.signal.addEventListener("abort", resolve, { once: true }));
    }
    run.resolve();
    await cleaning.promise;
    await assert.rejects(control("send", runId, { messages: [{ role: "user", content: "too late" }] }), { code: "CONFLICT" });
    await assert.rejects(control("pause", runId), { code: "CONFLICT" });
    await control("stop", runId);
    assert.equal(channel.signal.reason, priorAbort);
  } finally {
    run.resolve();
    cleanup.resolve();
    await finished.promise;
  }
  const { result } = await control("status", runId);
  assert.equal(result.stopReason, priorAbort ?? "failed");
  assert.deepEqual(result.error, priorAbort ? undefined : { code: "RUN_FAILED", stage: "setup", retryable: false });
  assert.doesNotMatch(JSON.stringify(result), /private setup details/);
});

for (const { source, stopReason, code, stage } of [
  { source: { code: -32000, errorCode: "PERMISSION_DENIED" }, stopReason: "denied", code: "PERMISSION_DENIED", stage: "setup" },
  { source: { code: "DENIED" }, stopReason: "denied", code: "PERMISSION_DENIED", stage: "setup" },
  { source: { code: "MODEL_UNAVAILABLE" }, stopReason: "failed", code: "MODEL_UNAVAILABLE", stage: "setup" },
  { source: { code: "CONTEXT_UNAVAILABLE" }, stopReason: "failed", code: "CONTEXT_UNAVAILABLE", stage: "context" },
  { source: { code: "UNEXPECTED" }, stopReason: "failed", code: "RUN_FAILED", stage: "setup" },
]) test(`pre-dispatch error ${source.errorCode ?? source.code} reports ${code}`, async () => {
  const { start } = fixture();
  const result = await start({}, async () => { throw Object.assign(new Error("private error details"), source); });
  assert.equal(result.stopReason, stopReason);
  assert.deepEqual(result.error, { code, stage, retryable: false });
  assert.doesNotMatch(JSON.stringify(result), /private error details/);
});

test("Delegate requires a distinct allowed peer and emits a request, not a recursive run", async () => {
  const { start, grants, gateway } = fixture();
  const events = [];
  gateway.emit = event => events.push(event);
  const config = { agentId: "a", scope: { targets: ["b"] }, tools: ["Delegate"] };
  await assert.rejects(start(config), { code: "PERMISSION_DENIED" });
  grants.add("agent.run.delegate");
  const submit = target => start(config, async ({ external }) => {
    await external[0].execute({ target, text: "check" });
    return answer;
  });
  assert.equal((await submit("other")).stopReason, "denied");
  assert.equal((await submit("b")).stopReason, "completed");
  assert.deepEqual(events.filter(event => event.type === "delegate").map(e => e.target), ["b"]);
});

test("stop during save preserves the completed model result without replay", async () => {
  const { start, control, grants } = fixture();
  grants.add("session.import");
  const saving = Promise.withResolvers();
  const saved = Promise.withResolvers();
  const host = { call: async method => {
    if (method === "pluginAgent.save") { saving.resolve(); return saved.promise; }
    return { token: "ok" };
  } };
  let calls = 0;
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, assert.fail, async () => { calls++; return answer; });
  const run = Promise.withResolvers();
  const pending = start({ keepTemporaryChat: true }, request => { run.resolve(request.runId); return service(request); });
  const runId = await run.promise;
  await saving.promise;
  await assert.rejects(control("send", runId, { messages: [{ role: "user", content: "too late" }] }), { code: "CONFLICT" });
  await assert.rejects(control("pause", runId), { code: "CONFLICT" });
  assert.equal((await control("stop", runId)).state, "stopping");
  const result = await pending;
  saved.resolve({ sessionId: "late" });
  assert.equal(result.stopReason, "completed");
  assert.equal(result.sessionId, undefined);
  assert.equal(result.saveError, "SAVE_UNKNOWN");
  assert.equal(calls, 1);
});

for (const turns of [1, 2]) test(`save keeps each reply once across a follow-up (${turns} turns) and preserves the acknowledged id`, async () => {
  const { start, grants, control } = fixture();
  grants.add("session.import");
  let payload;
  const host = { call: async (method, params) => {
    if (method === "pluginAgent.save") {
      payload = params;
      grants.delete("session.import");
      return { sessionId: "committed" };
    }
    return { token: "ok" };
  } };
  let runId;
  let accepted;
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, assert.fail, async request => {
    await request.beforeTurn();
    request.dispatched(1);
    accepted = await control("send", runId, { messages: [{ role: "user", content: "follow-up" }] });
    assert.deepEqual(await request.beforeTurn({ text: "first reply", turn: 1 }), ["follow-up"]);
    if (turns === 2) request.dispatched(2);
    return turns === 1 ? { ...answer, text: "first reply", stopReason: "max_tokens" } : { ...answer, turns };
  });
  const result = await start({ keepTemporaryChat: true }, request => {
    runId = request.runId;
    return service(request);
  });
  assert.deepEqual(payload.messages, turns === 1 ? input.messages : [...input.messages, { role: "assistant", content: "first reply" },
    { role: "user", content: "follow-up" }]);
  assert.equal(payload.text, turns === 1 ? "first reply" : "answer");
  assert.equal(result.pendingMessageCount, turns === 1 ? 1 : undefined);
  assert.deepEqual(result.undeliveredMessageIds, turns === 1 ? accepted.acceptedMessageIds : undefined);
  assert.equal(result.sessionId, "committed");
  assert.equal(result.saveError, "REFRESH_FAILED");
});

test("project search exposes a relative path and cannot override the run's scope", async () => {
  const { start, control, gateway, grants } = fixture();
  grants.add("agent.run.project");
  const config = { session: { projectId: "1" }, scope: { paths: ["src"] } };
  await assert.rejects(start({ ...config, tools: ["Write"] }), { code: "PERMISSION_DENIED" });
  grants.add("agent.run.project.write");
  await assert.rejects(start({ ...config, permissionMode: "readOnly", tools: ["Write"] }), { code: "PERMISSION_DENIED" });
  await assert.rejects(start({ ...config, context: { memory: true } }), { code: "INVALID_ARGUMENT" });
  const host = { call: async method => method === "pluginAgent.begin" ? { token: "ok", projectPath: "root", projectId: "1" } : {} };
  let tools;
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, assert.fail, async request => { tools = request.tools; return answer; });
  const done = Promise.withResolvers();
  gateway.emit = e => { if (e.state === "finished") done.resolve(); };
  const { runId } = await start({ ...config, background: true, tools: ["Grep", "Glob"] }, service);
  await done.promise;
  for (const tool of tools) assert.equal(tool.parameters.properties.path?.type, "string");
  assert.equal((await control("status", runId)).result.text, "answer");
  gateway.scoped = () => false;
  await assert.rejects(control("status", runId), { code: "PERMISSION_DENIED" });
});

test("bounded queue rejects overflow and forbids control payload escalation", async () => {
  const { start, cancel, control } = fixture();
  const wait = ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  try {
    const jobs = await Promise.all(Array.from({ length: 34 }, () => start({ background: true }, wait)));
    assert.equal(jobs.filter(j => j.state === "queued").length, 32);
    await assert.rejects(start({ background: true }), { code: "RATE_LIMITED" });
    await assert.rejects(control("stop", jobs[0].runId, { agentId: "other" }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(control("send", jobs[0].runId, { messages: [{ role: "assistant", content: "fake" }] }), { code: "INVALID_ARGUMENT" });
    const queued = jobs[2].runId;
    const { acceptedMessageIds } = await control("send", queued, { messages: [{ role: "user", content: "not dispatched" }] });
    const stopped = await control("stop", queued);
    assert.equal(stopped.state, "finished");
    assert.equal(stopped.result.stopReason, "cancelled");
    assert.equal(stopped.result.pendingMessageCount, 1);
    assert.deepEqual(stopped.result.undeliveredMessageIds, acceptedMessageIds);
  } finally { cancel(); }
});
