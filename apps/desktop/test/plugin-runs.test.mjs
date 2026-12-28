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

test("abort during save does not report completion or replay a successful model call", async () => {
  const { start, cancel, grants } = fixture();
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
  const pending = start({ keepTemporaryChat: true }, service);
  await saving.promise;
  cancel();
  const result = await pending;
  saved.resolve({ sessionId: "late" });
  assert.equal(result.stopReason, "cancelled");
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
  const service = createPluginRunService({ getHost: () => host, dataDir: "profile",
    resolveSessionModel: async () => ({ binding: { id: "test", modelId: "model", supportedThinkingLevels: [] } }),
  }, assert.fail, async request => {
    await control("send", runId, { messages: [{ role: "user", content: "follow-up" }] });
    await request.beforeTurn({ text: "first reply", turn: 1 });
    return turns === 1 ? { ...answer, text: "first reply", stopReason: "max_tokens" } : { ...answer, turns };
  });
  const result = await start({ keepTemporaryChat: true }, request => {
    runId = request.runId;
    return service(request);
  });
  assert.deepEqual(payload.messages, [...input.messages, { role: "assistant", content: "first reply" },
    { role: "user", content: "follow-up" }]);
  assert.equal(payload.text, turns === 1 ? "" : "answer");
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
    assert.equal((await control("stop", jobs[2].runId)).state, "finished");
  } finally { cancel(); }
});
