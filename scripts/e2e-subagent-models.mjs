#!/usr/bin/env node
/** E2E-166 and E2E-SUBAGENT-ordered-model-fallback-preserves-work: real sidecar + local transport. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readNdjsonLines } from "../packages/shared/dist/ndjson.js";
import { composeMentionPrompt, findAgentMentions } from "../packages/shared/dist/composer-trigger.js";
import { fileURLToPath } from "node:url";

const requests = [];
const resolutions = [];
const scenarios = new Map();
const events = [];
const pending = new Map();
const archivedHistories = new Map();
let dynamicEnabled = true;
let sequence = 0;
const server = createServer(async (req, res) => {
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    payload.fixtureAccount = req.headers["x-fixture-account"];
    const user = payload.messages.findLast((m) => m.role === "user");
    const userText = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content);
    const scenario = [...scenarios.values()].find((s) => userText.includes(s.marker));
    const isParent = payload.tools?.some((t) => t.function?.name === "Task");
    if (!isParent && payload.model.startsWith("unavailable-")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not found" } }));
      return;
    }
    const first = scenario && isParent && !scenario.called;
    if (first) scenario.called = true;
    const extension = !isParent && [...scenarios.values()].find((s) => s.extensionLoading && userText.includes(s.args.task));
    const discover = extension && !payload.messages.some((message) => message.role === "tool");
    const calls = first ? [["Task", scenario.args]] : discover ? [
      ["ToolSearch", { query: EXTENSION_SEARCH_QUERY }],
      ...(extension.extensionLoading.skills.mode === "auto" ? [["Skill", { id: extension.skillId }]] : []),
    ] : [];
    const delta = calls.length ? { role: "assistant", tool_calls: calls.map(([name, args], index) => ({
      index, id: `call_${++sequence}`, type: "function", function: { name, arguments: JSON.stringify(args) },
    })) } : { role: "assistant", content: "Fixture finished." };
    const base = { id: `chatcmpl-${++sequence}`, object: "chat.completion.chunk", created: 1, model: payload.model };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
const model = (modelId) => ({
  id: "fixture", name: "Fixture", baseUrl, modelId, apiKey: "", authKind: "none",
  apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"],
});
const bindings = { "fixture/private": model("private"), "fixture/allowed": model("allowed") };
const INHERIT_DENY_TOOLS = [
  "codemode",
  "Task",
  "TaskSend",
  "TaskWait",
  "TaskList",
  "TaskStop",
  "EnterPlanMode",
  "EnterGoalMode",
  "asktool",
  "new_context",
  "ToolSearch",
];
const fixturePluginTools = [
  { name: "plugin_fixture_echo", description: "Deterministic fixture plugin tool." },
];
const fixtureSkills = [
  {
    id: "fixture.skills/release-notes",
    name: "Fixture release notes",
    description: "Use the fixture release-note workflow.",
  },
];
const BASE_TOOLS = ["Read", "Bash", "Edit", "Write", "Glob", "Grep", "BrowserPreview"];
const NON_DELEGATE_TOOL_MARKERS = ["ScheduledTask", "GenerateImages", "PluginCheck", "PluginPack", "PluginScaffold"];
// Every tool fixture matches this query, without echoing a denied name in the next request.
const EXTENSION_SEARCH_QUERY = "fixture-capability-probe";
const unselectedSkill = {
  id: "fixture.skills/obscura-manual", name: "Obscura fixture manual", description: "skill_obscura_summary",
};
const privateSkill = { id: "subagent:owner-only", name: "Owner-only reference", description: "private_summary_marker" };
const skillBodies = new Map([
  [privateSkill.id, "private_body_marker"],
  [fixtureSkills[0].id, "selected_release_body"],
  [unselectedSkill.id, "skill_obscura_body"],
]);
const skillLoads = [];
function extensionTool(name, origin, marker) {
  return {
    name, ...origin, description: `${marker}_summary ${EXTENSION_SEARCH_QUERY}`,
    parameters: { type: "object", properties: { [`${marker}_input`]: { type: "string", description: `${marker}_parameter` } } },
  };
}
const selectedExtensions = {
  mcp: extensionTool("mcp_notes_read", { mcpServerId: "fixture-mcp-notes" }, "notes_fixture"),
  plugins: extensionTool(fixturePluginTools[0].name, { pluginId: "fixture-plugin-echo" }, "echo_fixture"),
};
const unselectedExtensions = [
  extensionTool("mcp_attic_fetch", { mcpServerId: "fixture-mcp-attic" }, "attic_fixture"),
  extensionTool("plugin_quartz_query", { pluginId: "fixture-plugin-quartz" }, "quartz_fixture"),
];
const EXPECTED_INHERITED_PARENT_TOOLS = [
  ...BASE_TOOLS,
  "PluginCheck",
  "PluginScaffold",
  "PluginPack",
  "plugin_fixture_echo",
  "Skill",
];
const builtinExplorerDefinition = {
  name: "explorer",
  description: "Built-in codebase explorer.",
  tools: ["Read", "Glob", "Grep", "Bash"],
  prompt: "Search the requested files and report exact paths.",
  source: "builtin",
};
const definition = (name, pin, options = {}) => ({
  name, description: "Read-only fixture", tools: options.tools ?? ["Read"], prompt: "Return Fixture finished without using tools.",
  source: "user",
  ...(options.inheritTools ? { inheritTools: true } : {}),
  ...(pin ? { model: { providerId: "fixture", modelId: pin } } : {}),
});
const child = spawn(process.execPath, [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))], {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, PI_DESKTOP_PLAN_UI_PROBE: "1" },
});
let stderr = "";
child.stderr.on("data", (chunk) => { stderr += chunk; });
const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const lines = readNdjsonLines(child.stdout, (line) => {
  const message = JSON.parse(line);
  if (message.method === "host.proxy") {
    const { method, params } = message.params;
    if (method === "provider.resolveSubagentModel") {
      resolutions.push(params.key);
      send(params.key === "fixture/dynamic" && dynamicEnabled
        ? { id: message.id, result: model("dynamic") }
        : { id: message.id, error: { code: -32000, message: "model is not enabled for delegation" } });
    } else if (method === "session.get") {
      const rows = archivedHistories.get(params.id) ?? [];
      const messageEnd = Math.min(params.messageBefore ?? rows.length, rows.length);
      const messageStart = Math.max(0, messageEnd - params.messageLimit);
      const messageRevision = `fixture-${params.id}`;
      send({ id: message.id, result: { session: {
        messages: rows.slice(messageStart, messageEnd),
        messageStart, messageEnd, messageRevision, hasMoreBefore: messageStart > 0,
      } } });
    } else if (method === "session.restoreContext") {
      send({ id: message.id, result: { session: {
        messages: [], compaction: null, nextCursor: null, readBytes: 0,
      } } });
    } else if (method === "tools.execute" && params.toolName === "Skill" && skillBodies.has(params.args?.id)) {
      const { id } = params.args;
      if (id === privateSkill.id) {
        assert.equal(params.privateSkillOwner, "worker");
        assert.ok(params.backgroundSubagent && params.backgroundDelegationId && params.turnId);
      }
      skillLoads.push(id);
      send({ id: message.id, result: { ok: true, content: skillBodies.get(id) } });
    } else {
      send({ id: message.id, result: {} });
    }
  } else if (message.id != null) {
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  } else if (message.method === "agent.event") events.push(message.params);
});
function rpc(method, params) {
  const id = `test-${++sequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timed out: ${method}`)); }, 10_000);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}
async function until(predicate) {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `sidecar scenario timed out\n${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function extensionParameterMarkers(tool) {
  return Object.entries(tool.parameters.properties).flatMap(([name, property]) => [name, property.description]);
}
function extensionMarkers(tool) {
  return [tool.name, tool.mcpServerId ?? tool.pluginId, tool.description.split(" ")[0], ...extensionParameterMarkers(tool)];
}
function assertExtensionRequests(id, delegates, { extensionLoading, workerTools, privateOnly }, loadedSkillIds) {
  const toolModes = Object.entries(selectedExtensions).map(([category, tool]) => [tool, extensionLoading[category].mode]);
  const skill = privateOnly ? privateSkill : fixtureSkills[0];
  const skillMode = extensionLoading.skills.mode;
  const skillBody = skillBodies.get(skill.id);
  const forbidden = [
    ...NON_DELEGATE_TOOL_MARKERS,
    ...(privateOnly ? [...Object.values(fixtureSkills[0]), skillBodies.get(fixtureSkills[0].id)] : []),
    ...Object.values(unselectedSkill), skillBodies.get(unselectedSkill.id),
    ...unselectedExtensions.flatMap(extensionMarkers),
    ...toolModes.filter(([, mode]) => mode === "off").flatMap(([tool]) => extensionMarkers(tool)),
    ...(skillMode === "off" ? [...Object.values(skill), skillBody] : []),
  ];
  assert.equal(delegates.length, 2, `${id}: expected the initial request and the request after ToolSearch`);
  for (const [index, request] of delegates.entries()) {
    const stage = `${id} ${index === 0 ? "initial" : "after ToolSearch"}`;
    const messages = JSON.stringify(request.messages);
    const declarations = JSON.stringify(request.tools);
    for (const [surface, serialized] of [["tools", declarations], ["messages", messages]]) {
      const leaked = forbidden.filter((marker) => serialized.includes(marker));
      assert.deepEqual(leaked, [], `${stage}: forbidden markers leaked in ${surface}`);
    }
    const activeTools = toolModes.filter(([, mode]) => mode === "all" || (mode === "auto" && index > 0)).map(([tool]) => tool);
    const expectedNames = [...(workerTools ?? BASE_TOOLS), "ToolSearch", ...activeTools.map((tool) => tool.name)];
    if (skillMode !== "off") expectedNames.push("Skill");
    assert.deepEqual(request.tools.map((tool) => tool.function.name).sort(), expectedNames.sort(), `${stage}: exact tool declarations`);
    for (const tool of activeTools) {
      const declared = request.tools.find((candidate) => candidate.function.name === tool.name).function;
      assert.equal(declared.description, tool.description, `${stage}: ${tool.name} description`);
      assert.deepEqual(declared.parameters.properties, tool.parameters.properties, `${stage}: ${tool.name} full parameter schema`);
    }
    if (skillMode !== "off") {
      for (const marker of Object.values(skill)) assert.ok(messages.includes(marker), `${stage}: selected skill metadata (${marker})`);
      assert.equal(messages.includes(skillBody), skillMode === "all" || index > 0, `${stage}: selected skill body timing`);
    }
    for (const [tool, mode] of toolModes) {
      if (mode !== "auto" || index !== 0) continue;
      assert.ok(messages.includes(tool.name) && messages.includes(tool.description), `${stage}: selected ${tool.name} has discovery metadata`);
      for (const marker of extensionParameterMarkers(tool)) {
        assert.ok(!messages.includes(marker) && !declarations.includes(marker), `${stage}: ${tool.name} has no deferred schema before search`);
      }
    }
  }
  const followUp = delegates[1].messages;
  const resultFor = (name) => {
    const call = followUp.flatMap((message) => message.tool_calls ?? []).find((call) => call.function.name === name);
    assert.ok(call, `${id}: ${name} call is present in the follow-up`);
    const result = followUp.find((message) => message.role === "tool" && message.tool_call_id === call.id);
    assert.ok(result, `${id}: ${name} result is present in the follow-up`);
    return JSON.stringify(result.content);
  };
  const searchResult = resultFor("ToolSearch");
  for (const [tool, mode] of toolModes) {
    if (mode === "auto") assert.ok(searchResult.includes(tool.name), `${id}: shared query activates selected ${tool.name}`);
  }
  if (skillMode === "auto") assert.ok(resultFor("Skill").includes(skillBody), `${id}: on-demand body came from Skill`);
  assert.deepEqual(loadedSkillIds, skillMode === "off" ? [] : [skill.id], `${id}: only the selected skill was fetched`);
}

async function run(id, args, expectedModel, keys = ["fixture/allowed"], sessionId = id, options = {}) {
  const inheritCatalog = options.inheritCatalog === true;
  const fallbackModels = options.fallbackModels;
  const primaryModel = options.primaryModel ?? (fallbackModels ? "unavailable-primary" : "private");
  const subagents = [
    { ...definition("reviewer", primaryModel),
      ...(fallbackModels ? { fallbackModels: fallbackModels.map((modelId) => ({ providerId: "fixture", modelId })) } : {}),
    },
    inheritCatalog ? builtinExplorerDefinition : definition("explorer"),
    ...(inheritCatalog ? [{
      ...definition("worker", undefined, { inheritTools: !options.workerTools, tools: options.workerTools ?? [] }),
      ...(options.extensionLoading ? { extensionLoading: options.extensionLoading } : {}),
      ...(options.privateOnly ? { privateSkills: [privateSkill] } : {}),
    }] : []),
  ];
  const marker = `scenario-${id}`;
  const mode = options.mode ?? "agent";
  const prompt = mode === "ptc" ? `@${args.agent} ${marker}` : marker;
  const mentions = findAgentMentions(prompt, new Set(subagents.map((agent) => agent.name)));
  if (options.archivedHistory) archivedHistories.set(sessionId, options.archivedHistory);
  const before = requests.length;
  const skillLoadsBefore = skillLoads.length;
  scenarios.set(id, { marker, args: { ...args, task: `Complete fixture ${id}.` },
    extensionLoading: options.extensionLoading, skillId: options.privateOnly ? privateSkill.id : fixtureSkills[0].id });
  await rpc("agent.prompt", {
    sessionId, turnId: id, content: composeMentionPrompt(prompt, [], mentions), mode, provider: model("parent"), thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    subagents,
    pluginTools: options.extensionLoading ? [
      ...Object.values(selectedExtensions), ...unselectedExtensions,
    ] : inheritCatalog ? fixturePluginTools : undefined,
    pluginSkills: options.privateOnly ? [] : options.extensionLoading ? [...fixtureSkills, unselectedSkill] : inheritCatalog ? fixtureSkills : undefined,
    subagentProviders: { ...bindings, ...options.bindings }, subagentModelKeys: keys,
  });
  await until(() => events.some((e) => e.sessionId === sessionId && e.turnId === id && e.event.type === "agent_end" && !e.parentToolCallId));
  // Background delegates can finish after the parent. Snapshot provider
  // requests only after this task has published its terminal result.
  if (fallbackModels || options.extensionLoading) {
    await until(() => events.some(({ sessionId: owner, turnId, event }) =>
      owner === sessionId && turnId === id && event.type === "message_end" &&
      event.message.role === "tool" && event.message.toolName === "Task" &&
      ["completed", "failed", "aborted", "stopped", "timed_out"].includes(event.message.toolResult?.details?.status)));
  }
  const captured = requests.slice(before);
  const parent = captured.find((p) => p.tools?.some((t) => t.function?.name === "Task"));
  assert.ok(parent, "parent provider request reached local transport");
  if (options.privateOnly) {
    for (const request of captured.filter(p => p.tools?.some(t => t.function.name === "Task"))) {
      assert.ok(!request.tools.some(t => t.function.name === "Skill"), "private imports do not publish a parent Skill tool");
      for (const value of [...Object.values(privateSkill), skillBodies.get(privateSkill.id)]) {
        assert.ok(!JSON.stringify(request).includes(value), "private metadata or body entered the parent request");
      }
    }
  }
  if (mode === "ptc") {
    const names = parent.tools.map((tool) => tool.function.name);
    assert.ok(names.includes("codemode") && !names.includes("Read"));
    assert.match(JSON.stringify(parent.messages.filter((message) => message.role === "user")), /explicitly delegated.*`Task`/);
  }
  const system = parent.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
  assert.ok(!system.includes("`fixture/private`"), "private pin must not enter override catalog");
  assert.ok(parent.tools.find((t) => t.function?.name === "Task").function.description.includes(`Default model: fixture/${primaryModel}`));
  const delegates = captured.filter((p) => !p.tools?.some((t) => t.function?.name === "Task"));
  assert.ok(delegates.every((p) => p.fixtureAccount !== "private-account"), "resume must not send a request using another definition's private binding");
  if (expectedModel) assert.deepEqual(delegates.map((p) => p.model), options.expectedAttempts ?? [expectedModel]);
  else {
    assert.equal(delegates.length, 0, "forbidden override must not issue a provider request");
    assert.ok(captured.some((p) => p.messages.some((m) => m.role === "tool" && JSON.stringify(m.content).includes("not available for delegation"))));
  }
  if (id === "empty-override-guidance") {
    const task = parent.tools.find((tool) => tool.function?.name === "Task");
    const toolResult = captured.flatMap((request) => request.messages)
      .find((message) => message.role === "tool" && JSON.stringify(message.content).includes("not available for delegation"));
    for (const text of [system, task.function.description, JSON.stringify(toolResult?.content)]) {
      assert.ok(text.includes("Settings → Models"), "empty overrides must point to model settings");
      assert.ok(text.includes("Advanced") && text.includes("Available for AI delegation") && text.includes("save"), "guidance must name the opt-in control and save action");
      assert.ok(text.includes("Omit"), "empty overrides must not imply delegation is unavailable");
    }
  }
  if (fallbackModels) {
    for (const pin of fallbackModels) {
      assert.ok(!system.includes(`\`fixture/${pin}\``), "fallback pin stays out of the override catalog");
    }
    const taskMessages = events.filter((e) => e.sessionId === sessionId && e.turnId === id && e.event.type === "message_end")
      .map((e) => e.event.message).filter((m) => m.role === "tool" && m.toolName === "Task");
    const settled = taskMessages.at(-1)?.toolResult?.details;
    const expectedStatus = options.expectedStatus ?? "completed";
    const failures = options.expectedAttempts.filter((name) => name.startsWith("unavailable-"));
    assert.equal(settled?.modelId, expectedModel, "settlement keeps the effective model");
    assert.equal(settled?.status, expectedStatus, "the child must settle, not remain running or report false success");
    assert.deepEqual((settled.modelFailures ?? []).map((failure) => ({ model: failure.model, code: failure.code })),
      failures.map((name) => ({ model: `fixture/${name}`, code: "MODEL_NOT_CONFIGURED" })),
      "settlement preserves every failed model in order");
    if (expectedStatus === "failed") assert.equal(settled.error?.code, "MODEL_NOT_CONFIGURED");
    else assert.equal(settled.error, undefined);
    const reports = events.filter((e) => e.sessionId === sessionId && e.turnId === id && e.parentToolCallId &&
      e.event.type === "message_end" && e.event.message.role === "assistant" &&
      e.event.message.status === "complete" && e.event.message.content === "Fixture finished.");
    assert.deepEqual(reports.map((e) => e.event.message.modelId), expectedStatus === "completed" ? [expectedModel] : [],
      "only the successful child model writes the final report");
    for (const attempted of options.expectedAttempts.slice(1)) {
      assert.ok(taskMessages.some((message) => message.toolResult?.details?.modelId === attempted &&
        message.toolResult?.details?.status === "running"), "live Task metadata changes at every fallback");
    }
    for (const request of delegates) {
      const users = request.messages.filter((message) => message.role === "user");
      assert.equal(users.length, 1, "fallback retains the original task once");
      assert.ok(JSON.stringify(users[0].content).includes(`Complete fixture ${id}.`));
    }
    console.log(`PASS E2E-SUBAGENT-ordered-model-fallback-preserves-work ${id}: ${delegates.map((p) => p.model).join(" -> ")} => ${settled.status}`);
  }
  if (inheritCatalog) {
    const delegated = delegates.find((request) =>
      request.messages.some((message) =>
        message.role === "system" && String(message.content).includes(`\"${args.agent}\" subagent`),
      ),
    );
    assert.ok(delegated, `${args.agent} delegate provider request reached local transport`);
    const delegatedToolNames = delegated.tools.map((tool) => tool.function?.name);
    const delegatedSystem = delegated.messages
      .filter((message) => message.role === "system")
      .map((message) => String(message.content))
      .join("\n");
    if (options.extensionLoading) {
      assertExtensionRequests(id, delegates, options, skillLoads.slice(skillLoadsBefore));
    } else if (args.agent === "worker") {
      assert.match(
        parent.tools.find((tool) => tool.function?.name === "Task").function.description,
        /worker \(tools: inherit\)/,
      );
      assert.match(system, /# Skills/);
      assert.match(system, /fixture\.skills\/release-notes/);
      assert.ok(delegatedToolNames.includes("Skill"), "inherit worker receives Skill");
      assert.ok(
        delegatedToolNames.includes("plugin_fixture_echo"),
        "inherit worker receives the fixture plugin tool",
      );
      assert.match(delegatedSystem, /# Skills/);
      assert.match(delegatedSystem, /fixture\.skills\/release-notes/);
      assert.match(delegatedSystem, /You may change files/);
      for (const inherited of EXPECTED_INHERITED_PARENT_TOOLS) {
        assert.ok(
          delegatedToolNames.includes(inherited),
          `inherit worker receives parent catalog tool ${inherited}`,
        );
      }
      for (const denied of INHERIT_DENY_TOOLS) {
        assert.ok(!delegatedToolNames.includes(denied), `${denied} must not be inherited`);
      }
    } else {
      assert.deepEqual(delegatedToolNames, ["Read", "Glob", "Grep", "Bash"]);
      assert.ok(!delegatedToolNames.includes("Skill"), "builtin explorer must not inherit Skill");
      assert.ok(!delegatedSystem.includes("# Skills"), "builtin explorer must not receive Skill guidance");
    }
  }
  if (!fallbackModels) console.log(`PASS E2E-166 ${id}`);
  return rpc("agent.testRuntimeIdentity", { sessionId });
}
try {
  await run("private-cross-definition", { agent: "explorer", model: "fixture/private" });
  assert.deepEqual(resolutions, ["fixture/private"]);
  await run("definition-default", { agent: "reviewer" }, "private");
  await run("own-pin-echo", { agent: "reviewer", model: "fixture/private" }, "private");
  assert.deepEqual(resolutions, ["fixture/private"]);
  await run("allowed-overrides-pin", { agent: "reviewer", model: "fixture/allowed" }, "allowed");
  const demand = await run("on-demand-opt-in", { agent: "explorer", model: "fixture/dynamic" }, "dynamic", ["fixture/allowed"], "demand");
  const demandAgain = await run("on-demand-reuse", { agent: "explorer", model: "fixture/dynamic" }, "dynamic", ["fixture/allowed"], "demand");
  assert.equal(demand.runtimeId, demandAgain.runtimeId, "on-demand grants must not retire an idle runtime");
  assert.equal(resolutions.filter((key) => key === "fixture/dynamic").length, 2, "each new prompt reauthorizes an on-demand grant");
  dynamicEnabled = false;
  const revoked = await run("on-demand-revoked", { agent: "explorer", model: "fixture/dynamic" }, undefined, ["fixture/allowed"], "demand");
  assert.equal(revoked.runtimeId, demand.runtimeId, "revocation must work even when the launch catalog is unchanged");
  dynamicEnabled = true;
  const restartedHistory = [
    { id: "old-task", role: "tool", content: "", createdAt: "2026-09-21T00:00:00.000Z", toolName: "Task", toolCallId: "old-task",
      toolArgs: { agent: "explorer", task: "Inspect the fixture." }, toolStatus: "success",
      toolResult: { details: { delegationId: "old-delegation", status: "completed", modelId: "parent" } } },
    { id: "old-child", role: "assistant", content: "Fixture inspected.", status: "complete", createdAt: "2026-09-21T00:00:01.000Z",
      parentToolCallId: "old-task", agentName: "explorer", providerId: "fixture", modelId: "parent" },
  ];
  await run("resume-private-collision", { agent: "explorer", resume: "old-delegation" }, "parent", [], "resume-restarted", {
    archivedHistory: restartedHistory,
    bindings: { "fixture/private": { ...model("parent"), id: "private-account", headers: { "x-fixture-account": "private-account" } } },
  });
  await run("session-inheritance", { agent: "explorer", model: "fixture/parent" }, "parent", []);
  const first = await run("before-revocation", { agent: "explorer", model: "fixture/allowed" }, "allowed", ["fixture/allowed"], "reload");
  const second = await run("after-revocation", { agent: "explorer", model: "fixture/allowed" }, undefined, [], "reload");
  assert.notEqual(first.runtimeId, second.runtimeId, "changed opt-in must retire an idle runtime");
  await run(
    "inherit-parent-tools",
    { agent: "worker" },
    "parent",
    ["fixture/allowed"],
    "inherit-tools",
    { inheritCatalog: true },
  );
  await run(
    "builtin-explorer-no-inherit",
    { agent: "explorer" },
    "parent",
    ["fixture/allowed"],
    "inherit-tools",
    { inheritCatalog: true },
  );
  for (const agent of ["explorer", "worker"]) {
    const id = `ptc-mention-${agent}`;
    await run(id, { agent }, "parent", ["fixture/allowed"], id, { inheritCatalog: true, mode: "ptc" });
  }
  for (const mode of ["agent", "ptc"]) {
    for (const workerTools of [undefined, ["Read"]]) {
      for (const [skills, mcp, plugins] of [["all", "all", "auto"], ["auto", "auto", "all"]]) {
        const id = `extension-loading-${mode}-${workerTools ? "explicit" : "inherit"}-skills-${skills}`;
        await run(id, { agent: "worker" }, "parent", [], id, {
          inheritCatalog: true, mode, workerTools, expectedAttempts: ["parent", "parent"],
          extensionLoading: {
            skills: { mode: skills, include: [fixtureSkills[0].id] },
            mcp: { mode: mcp, include: [selectedExtensions.mcp.mcpServerId] },
            plugins: { mode: plugins, include: [selectedExtensions.plugins.pluginId] },
          },
        });
      }
    }
    for (const loading of ["auto", "all"]) {
      const owner = `extension-loading-${mode}-private-${loading}`;
      await run(owner, { agent: "worker" }, "parent", [], owner, {
        inheritCatalog: true, mode, privateOnly: true, expectedAttempts: ["parent", "parent"],
        extensionLoading: {
          skills: { mode: loading, include: [privateSkill.id] },
          plugins: { mode: "off" }, mcp: { mode: "auto", include: [selectedExtensions.mcp.mcpServerId] },
        },
      });
    }
    const dynamic = `extension-loading-${mode}-auto-include`;
    await run(dynamic, { agent: "worker" }, "parent", [], dynamic, {
      inheritCatalog: true, mode, expectedAttempts: ["parent", "parent"],
      extensionLoading: {
        skills: { mode: "auto", exclude: [unselectedSkill.id] },
        mcp: { mode: "auto", exclude: [unselectedExtensions[0].mcpServerId] },
        plugins: { mode: "all", exclude: [unselectedExtensions[1].pluginId] },
      },
    });
    const id = `extension-loading-${mode}-mcp-only`;
    await run(id, { agent: "worker" }, "parent", [], id, {
      inheritCatalog: true, mode, expectedAttempts: ["parent", "parent"],
      extensionLoading: { skills: { mode: "off" }, plugins: { mode: "off" }, mcp: { mode: "auto", include: [selectedExtensions.mcp.mcpServerId] } },
    });
  }
  for (const failedCount of [0, 1, 2, 3]) {
    const unavailable = ["unavailable-primary", "unavailable-secondary", "unavailable-third"].slice(0, failedCount);
    const expectedAttempts = [...unavailable, "fallback-private"];
    const chain = [...expectedAttempts, "unused-tail"];
    const id = `model-fallback-${failedCount}-unavailable`;
    await run(id, { agent: "reviewer" }, "fallback-private", [], id, {
      primaryModel: chain[0],
      fallbackModels: chain.slice(1),
      bindings: Object.fromEntries(chain.map((name) => [`fixture/${name}`, model(name)])),
      expectedAttempts,
    });
  }
  const unavailable = ["unavailable-primary", "unavailable-secondary", "unavailable-third", "unavailable-fourth"];
  await run("model-fallback-all-unavailable", { agent: "reviewer" }, "unavailable-fourth", [], "fallback-exhausted", {
    fallbackModels: unavailable.slice(1),
    bindings: Object.fromEntries(unavailable.map((name) => [`fixture/${name}`, model(name)])),
    expectedAttempts: unavailable,
    expectedStatus: "failed",
  });
  await run("empty-override-guidance", { agent: "explorer", model: "guessed/model" }, undefined, [], "empty-catalog");
  await run("empty-override-inheritance", { agent: "explorer" }, "parent", [], "empty-catalog");
  console.log("PASS E2E-166 changed opt-in rebuilds the sidecar runtime");
} finally {
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
  lines.close();
  for (const entry of pending.values()) clearTimeout(entry.timer);
  await new Promise((resolve) => server.close(resolve));
}
