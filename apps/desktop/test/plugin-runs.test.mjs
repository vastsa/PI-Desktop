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
  const gateway = { active: () => true, granted: key => grants.has(key), lookup: name => registry.get(name), audit: row => audit.push(row) };
  const runs = new PluginRuns();
  const owner = {};
  const start = (extra, service = async () => answer) => runs.start(owner, "test", { ...input, ...extra }, service, gateway);
  return { start, grants, registry, gateway, audit, cancel: () => runs.cancel(owner) };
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
  const { start, registry, grants } = fixture();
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
  assert.equal((await invoke(() => registry.set("lookup", { ...tool, pluginId: "other" }))).stopReason, "denied");
  await assert.rejects(start(extra), { code: "PERMISSION_DENIED" });
});

test("timeouts, unloading and concurrency are scoped to a plugin generation", async () => {
  const { start, cancel } = fixture();
  const wait = ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const a = start({}, wait);
  const b = start({}, wait);
  await assert.rejects(start({}), { code: "RATE_LIMITED" });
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
