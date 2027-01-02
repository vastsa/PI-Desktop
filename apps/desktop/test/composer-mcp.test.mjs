import { builtinModeRuns } from "./helpers/builtin-mode-runs.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createComposerCommandService, registerComposerIpc } = await import("../electron/main/ipc/composer-ipc.ts");

const record = (id, extra = {}) => ({ id, label: "Documentation", transport: "http", enabled: true, createdAt: "", updatedAt: "", ...extra });
const ready = (serverId) => ({ serverId, state: "ready", toolCount: 1, toolNames: ["search"], updatedAt: 0 });
function service(records, statuses) {
  return createComposerCommandService({
    plugins: { listLoaded: () => [], getSkills: () => [], getCommands: () => [] },
    agentExtensions: { allCommands: () => [] },
    activeUserSkills: async () => [], pluginActiveInProject: () => true,
    loadComposerTemplatesCached: async () => [],
    userMcp: { listRecords: () => records, listStatuses: () => statuses, toolsForProject: async () => [] },
  });
}
test("slash source lists only ready MCP servers in the current project without credentials", async () => {
  const records = [record("docs", { url: "https://private.invalid", headers: { Authorization: "secret" } }), record("off", { enabled: false }), record("other", { scope: { mode: "projects", projects: ["/other"] } }), record("idle")];
  const commands = await service(records, records.slice(0, 3).map(r => ready(r.id))).buildComposerCommands("/repo");
  const mcp = commands.filter(c => c.kind === "mcp");
  assert.equal(mcp.length, 2);
  assert.equal(mcp[0].name, "mcp:docs");
  assert.equal(mcp[0].title, "Documentation");
  assert.doesNotMatch(JSON.stringify(mcp), /secret|private.invalid/);
});

test("subagent skill picker reads skill metadata without connecting MCP servers", async () => {
  const handlers = new Map();
  registerComposerIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    optionalWorkspaceRoot: async () => "/repo",
    plugins: { listLoaded: () => [], getSkills: () => [{ pluginId: "docs", id: "docs/read", name: "Read" }] },
    activeUserSkills: async () => [], pluginActiveInProject: () => true,
    refreshUserMcp: () => assert.fail("catalog must not refresh MCP"),
    userMcp: { toolsForProject: () => assert.fail("catalog must not start MCP") },
  });
  const { IPC: channels } = await import("@pi-desktop/shared");
  const { commands } = await handlers.get(channels.invoke.composerCommands)({ skillsOnly: true });
  assert.ok(commands.every(command => command.kind === "skill"));
  assert.ok(commands.some(command => command.skillId === "docs/read"));
});

const { expandMcpInvocation } = await import("../electron/main/composer-mcp.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { STEERING_OUTCOME_UNKNOWN, TRUSTED_AGENT_HOST_MESSAGE_ID, TRUSTED_STEERING_DELIVERY } = await import("../electron/main/agent-host-bridge.ts");
const { findSkillMentions, formatCommandInsert, IPC } = await import("@pi-desktop/shared");

test("selection uses stable encoded IDs even when labels match", async () => {
  const records = [record("docs one"), record("docs/two")];
  const commands = await service(records, records.map(r => ready(r.id))).buildComposerCommands(null);
  assert.deepEqual(commands.filter(c => c.kind === "mcp" && !c.mcpToolName).map(c => c.name), ["mcp:docs%20one", "mcp:docs%2Ftwo"]);
  const input = "/mcp:docs%2Ftwo find API docs";
  const expansion = expandMcpInvocation(input, commands);
  assert.equal(expansion.command, input);
  assert.deepEqual(expansion.mcpServerIds, ["docs/two"]);
  assert.doesNotMatch(expansion.expanded, /ToolSearch|mcp_docs_two_/);
  assert.match(expansion.expanded, /find API docs$/);
  assert.throws(() => expandMcpInvocation("/mcp:docs%2Ftwo", commands), { errorCode: "COMPOSER_MCP_REQUEST_REQUIRED" });
  assert.deepEqual(
    expandMcpInvocation("/mcp:docs%2Ftwo", commands, true).mcpServerIds,
    ["docs/two"],
  );
  assert.equal(expandMcpInvocation("ordinary text /mcp:docs", commands), null);
  assert.equal(expandMcpInvocation("/mcp:docs template text", [{ name: "mcp:docs", kind: "template" }]), null);
});

function promptFixture(commandService, projectPath = "/repo", remoteWorkspace, options = {}) {
  const handlers = new Map();
  const calls = [];
  const sidecarCalls = [];
  let released = false;
  const host = { async call(method, params) {
    calls.push({ method, params });
    if (method === "settings.get") return {};
    if (method === "session.get") return { session: { id: "target", projectPath, remoteWorkspace, messages: options.messages ?? [] } };
    if (method === "session.containsMessage") {
      if (options.containsMessageError) throw options.containsMessageError;
      const ids = options.containedMessageIds ?? (options.messages ?? []).map((message) => message.id);
      return { contains: ids.includes(params.messageId) };
    }
    if (method === "session.beginTurn") return { turnId: "turn-1" };
    if (method === "session.appendMessage") return {};
    assert.fail(`unexpected RPC ${method}`);
  } };
  registerAgentIpc({
    modeRuns: builtinModeRuns,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => ({ setProjectInstructionRoot() {}, async call(method, params) {
      sidecarCalls.push({ method, params });
      if (method === "agent.steeringContext") return { projectPath, remoteWorkspace, supportsVision: false };
      if (method === "agent.steer" && options.steerError) throw options.steerError;
      return { accepted: true, turnId: "turn-1" };
    } }),
    getAgentHostBridge: () => options.bridge ?? null,
    isTurnDispatchable: options.isTurnDispatchable ?? (() => true),
    logger: { app() {} }, vendorOAuth: {}, agentExtensions: {}, cancelSessionTools() {},
    persistenceOutbox: { async hasPendingMessage(_sessionId, messageId) { return (options.pendingMessageIds ?? []).includes(messageId); } }, dataDir: "/unused-for-no-attachments",
    activeTurns: new Map(), activeTurnUsages: new Map(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    recordTurnStart() {},
    resolveAgentRuntimeLaunch: options.launch ?? (async () => ({
      projectPath, providerId: "provider", modelId: "model",
      sidecarParams: { sessionId: "target", provider: { modelConfig: { input: ["text"] } } },
    })),
    acquireSessionOperation: async () => () => { released = true; },
    finishTurn: async () => { assert.fail("no turn failure expected"); },
    emitAgentEvent() {}, setNotificationViewingSessionId: options.onViewing ?? (() => {}),
    optionalWorkspaceRoot: async () => projectPath,
    composerCommandService: commandService,
    turnSkillSources: options.turnSkillSources ?? { published: () => [], current: async () => [] },
    loadComposerTemplatesCached: async () => [],
  });
  return { calls, sidecarCalls, released: () => released,
    dispatch: request => handlers.get(IPC.invoke.agentPrompt)(request),
    prompt: (content, extra = {}) => handlers.get(IPC.invoke.agentPrompt)({ sessionId: "target", content, ...extra }),
    steer: (content, extra = {}) => handlers.get(IPC.invoke.agentSteer)({ sessionId: "target", content, expectedTurnId: "turn-1", ...extra }),
  };
}

test("menu selection reaches runtime with MCP instructions and preserves the visible command", async () => {
  const catalog = service([record("docs")], [ready("docs")]);
  const selected = (await catalog.buildComposerCommands("/repo")).find(c => c.kind === "mcp");
  const input = `/${selected.name} find API docs`;
  const fixture = promptFixture(catalog);
  await fixture.prompt(input);
  const row = fixture.calls.find(c => c.method === "session.appendMessage").params.message;
  assert.equal(row.command, input);
  assert.match(row.content, /Documentation/);
  assert.deepEqual(fixture.sidecarCalls[0].params.mcpServerIds, ["docs"]);
  assert.equal(fixture.sidecarCalls[0].params.content, row.content);
  assert.equal(fixture.released(), true);
});

test("Skill commands use an explicit namespace and resolve original ids at send time", async () => {
  const catalog = createComposerCommandService({
    plugins: {
      listLoaded: () => [],
      getSkills: () => [{ id: "plugin/review", name: "Plugin review", pluginId: "review-plugin" }],
      getCommands: () => [],
    },
    agentExtensions: { allCommands: () => [] },
    activeUserSkills: async () => [{ id: "review", name: "User review" }],
    disabledBuiltinSkills: async () => ["pi-desktop/imagegen"],
    pluginActiveInProject: () => true,
    loadComposerTemplatesCached: async () => [{ name: "review" }],
  });
  const commands = await catalog.buildComposerCommands("/repo");
  const skills = commands.filter((command) => command.kind === "skill");
  const builtinSkill = skills.find((command) => command.skillId === "pi-desktop/imagegen");
  const pluginSkill = skills.find((command) => command.skillId === "plugin/review");
  const userSkill = skills.find((command) => command.skillId === "review");

  assert.equal(builtinSkill, undefined);
  assert.equal(pluginSkill?.name, "skill:plugin/review");
  assert.equal(userSkill?.name, "skill:review");
  assert.equal(commands.find((command) => command.name === "review")?.kind, "template");

  const activeSkills = new Map(skills.map(({ name, skillId }) => [name, skillId]));
  assert.deepEqual(findSkillMentions("/review please", activeSkills), []);
  const input = `${formatCommandInsert(pluginSkill.name)}review the plugin ${formatCommandInsert(userSkill.name)}also review this`;
  const expectedMentions = findSkillMentions(input, activeSkills);
  assert.deepEqual(expectedMentions.map((mention) => mention.id), ["plugin/review", "review"]);

  const fixture = promptFixture(catalog);
  await fixture.prompt(input);
  const row = fixture.calls.find((call) => call.method === "session.appendMessage").params.message;
  assert.equal(row.command, input);
  assert.deepEqual(row.skillMentions, expectedMentions);
  assert.match(row.content, /"plugin\/review", "review"/);
  assert.match(row.content, /review the plugin.*also review this/s);
});

test("an attachment alone supplies request context for an MCP selection", async () => {
  const projectPath = process.cwd();
  const fixture = promptFixture(service([record("docs")], [ready("docs")]), projectPath);
  const input = "/mcp:docs";
  await fixture.prompt(input, {
    attachments: [{ path: fileURLToPath(new URL("../package.json", import.meta.url)), name: "package.json", kind: "file" }],
  });
  const message = fixture.calls.find(c => c.method === "session.appendMessage").params.message;
  assert.equal(message.command, input);
  assert.equal(message.attachments.length, 1);
  assert.deepEqual(fixture.sidecarCalls[0].params.mcpServerIds, ["docs"]);
});

for (const method of ["prompt", "steer"]) {
  test(`command-only MCP ${method} is rejected before dispatching work`, async () => {
    const fixture = promptFixture(service([record("docs")], [ready("docs")]));
    await assert.rejects(fixture[method]("/mcp:docs"), { errorCode: "COMPOSER_MCP_REQUEST_REQUIRED" });
    assert(!fixture.calls.some(c => ["session.beginTurn", "session.appendMessage"].includes(c.method)));
    assert(!fixture.sidecarCalls.some(c => c.method === `agent.${method}`));
    assert.equal(fixture.released(), method === "prompt");
  });
}

for (const change of ["disconnect", "disable", "scope"]) {
  test(`send revalidates ${change} before opening or persisting a turn`, async () => {
    const records = [record("docs")];
    const statuses = [ready("docs")];
    const catalog = service(records, statuses);
    assert((await catalog.buildComposerCommands("/repo")).some(c => c.kind === "mcp"));
    if (change === "disconnect") statuses[0].state = "failed";
    if (change === "disable") records[0].enabled = false;
    if (change === "scope") records[0].scope = { mode: "projects", projects: ["/other"] };
    const fixture = promptFixture(catalog);
    await assert.rejects(fixture.prompt("/mcp:docs find API docs"), { errorCode: "COMPOSER_MCP_UNAVAILABLE" });
    assert(!fixture.calls.some(c => ["session.beginTurn", "session.appendMessage"].includes(c.method)));
    assert.equal(fixture.sidecarCalls.length, 0);
    assert.equal(fixture.released(), true);
  });
}


test("steering uses the same MCP expansion and preserves typed text", async () => {
  const fixture = promptFixture(service([record("docs")], [ready("docs")]));
  await fixture.steer("/mcp:docs find API docs");
  const sent = fixture.sidecarCalls.find(c => c.method === "agent.steer").params;
  assert.equal(sent.message.command, "/mcp:docs find API docs");
  assert.match(sent.content, /Documentation/);
  assert.deepEqual(sent.mcpServerIds, ["docs"]);
  assert.equal(sent.message.content, sent.content);
});

test("failed expert admission preserves history for edits and retries", async () => {
  for (const replacement of [{ truncateFromMessageId: "user-1" }, { truncateBefore: 2 }]) {
    const fixture = promptFixture(service([], []), "/repo", undefined, {
      launch: async () => {
        throw Object.assign(new Error("disabled"), { errorCode: "EXPERT_UNAVAILABLE" });
      },
    });
    await assert.rejects(fixture.prompt("retry", replacement), { errorCode: "EXPERT_UNAVAILABLE" });
    assert(!fixture.calls.some(({ method }) => ["session.truncateFrom", "session.beginTurn"].includes(method)));
    assert.deepEqual(fixture.sidecarCalls, []);
    assert(fixture.released());
  }
});

test("trusted queue steering uses and reserves the server-minted steering message id", async () => {
  const clientMessageId = "550e8400-e29b-41d4-a716-4466554400c1";
  const steeringMessageId = "550e8400-e29b-41d4-a716-4466554400d1";
  const reservations = [];
  const releases = [];
  const fixture = promptFixture(service([], []), "/repo", undefined, {
    messages: [{ id: clientMessageId, role: "user", content: "existing", createdAt: "2026-09-10T00:00:00.000Z", status: "complete" }],
    bridge: {
      queue: { list: () => [] },
      reserveTranscriptMessageId: (sessionId, messageId, turnId) => {
        reservations.push({ sessionId, messageId, turnId });
        let released = false;
        const release = () => { if (!released) { released = true; releases.push(messageId); } };
        return release;
      },
    },
  });
  await fixture.steer("hello", {
    messageId: clientMessageId,
    [TRUSTED_STEERING_DELIVERY]: steeringMessageId,
  });
  const sent = fixture.sidecarCalls.find(call => call.method === "agent.steer").params;
  assert.equal(sent.message.id, steeringMessageId);
  assert.deepEqual(reservations, [{ sessionId: "target", messageId: steeringMessageId, turnId: "turn-1" }]);
  assert.deepEqual(releases, []);
});

test("trusted queue steering refuses a non-UUID or already used steering message id", async () => {
  const usedId = "550e8400-e29b-41d4-a716-4466554400e1";
  for (const [deliveryId, options] of [
    ["queued-turn-1", {}],
    [usedId, { messages: [{ id: usedId, role: "user", content: "existing", createdAt: "2026-09-10T00:00:00.000Z", status: "complete" }] }],
  ]) {
    const released = [];
    const fixture = promptFixture(service([], []), "/repo", undefined, {
      ...options,
      bridge: {
        queue: { list: () => [] },
        reserveTranscriptMessageId: (_sessionId, messageId) => () => { released.push(messageId); },
      },
    });
    await assert.rejects(
      fixture.steer("hello", { [TRUSTED_STEERING_DELIVERY]: deliveryId }),
      { errorCode: deliveryId === "queued-turn-1" ? "INVALID_ARGUMENT" : "CONFLICT" },
    );
    assert.equal(fixture.sidecarCalls.some(call => call.method === "agent.steer"), false);
    if (deliveryId !== "queued-turn-1") assert.deepEqual(released, [usedId]);
  }
});

test("trusted queue prompt revalidates its admitted message id against the full transcript and outbox", async () => {
  const clientMessageId = "550e8400-e29b-41d4-a716-4466554400f1";
  const latest = { id: "550e8400-e29b-41d4-a716-4466554400f0", role: "user", content: "newer", createdAt: "2026-09-10T00:00:00.000Z", status: "complete" };
  for (const source of ["transcript", "outbox"]) {
    const reservations = [];
    const released = [];
    const fixture = promptFixture(service([], []), "/repo", undefined, {
      messages: [latest],
      ...(source === "transcript" ? { containedMessageIds: [clientMessageId, latest.id] } : {}),
      ...(source === "outbox" ? { pendingMessageIds: [clientMessageId] } : {}),
      bridge: {
        reserveTranscriptMessageId: (_sessionId, messageId, turnId, options) => {
          reservations.push({ messageId, turnId, options });
          let active = true;
          return () => { if (active) { active = false; released.push(messageId); } };
        },
      },
    });
    await fixture.prompt("queued boundary input", {
      messageId: clientMessageId,
      [TRUSTED_AGENT_HOST_MESSAGE_ID]: clientMessageId,
    });
    const appended = fixture.calls.find((call) => call.method === "session.appendMessage").params.message;
    assert.equal(appended.content, "queued boundary input");
    assert.notEqual(appended.id, clientMessageId);
    assert.match(appended.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(reservations.map((entry) => entry.messageId), [clientMessageId, appended.id]);
    assert.deepEqual(reservations[0].options, { reuseAdmission: true });
    assert.equal(reservations[1].options, undefined);
    assert.deepEqual(released, [clientMessageId, appended.id]);
  }
});

test("trusted queue prompt releases its reservation when transcript validation fails", async () => {
  const clientMessageId = "550e8400-e29b-41d4-a716-4466554400f2";
  const released = [];
  const failure = new Error("transcript lookup unavailable");
  const fixture = promptFixture(service([], []), "/repo", undefined, {
    containsMessageError: failure,
    bridge: {
      reserveTranscriptMessageId: (_sessionId, messageId) => () => { released.push(messageId); },
    },
  });
  await assert.rejects(fixture.prompt("queued boundary input", {
    messageId: clientMessageId,
    [TRUSTED_AGENT_HOST_MESSAGE_ID]: clientMessageId,
  }), failure);
  assert.deepEqual(released, [clientMessageId]);
  assert.equal(fixture.sidecarCalls.some((call) => call.method === "agent.prompt"), false);
});

test("internal queue dispatch cannot clear the focused renderer's notification context", async () => {
  const viewed = [];
  const fixture = promptFixture(service([], []), "/repo", undefined, { onViewing: value => viewed.push(value) });
  const { markInternalPrompt } = await import("../electron/main/runtime/user-message-provenance.ts");
  const request = { sessionId: "target", content: "queued" };
  markInternalPrompt(request);
  await fixture.dispatch(request);
  assert.deepEqual(viewed, []);
});

test("steer failures identify whether the runtime RPC may have accepted input", async () => {
  const timeout = new Error("steer response timeout");
  const lost = promptFixture(service([], []), "/repo", undefined, { steerError: timeout });
  await assert.rejects(lost.steer("hello"), (error) =>
    error === timeout && error[STEERING_OUTCOME_UNKNOWN] === true);

  const ended = Object.assign(new Error("The target turn has ended"), { errorCode: "TURN_NOT_FOUND" });
  const refused = promptFixture(service([], []), "/repo", undefined, { steerError: ended });
  await assert.rejects(refused.steer("hello"), (error) =>
    error === ended && error[STEERING_OUTCOME_UNKNOWN] === undefined);

  const preSteer = promptFixture(service([], []), "/repo", undefined, { isTurnDispatchable: () => false });
  await assert.rejects(preSteer.steer("hello"), (error) =>
    error?.errorCode === "TURN_NOT_FOUND" && error[STEERING_OUTCOME_UNKNOWN] === undefined);
  assert.equal(preSteer.sidecarCalls.some(call => call.method === "agent.steer"), false);
});

test("steer keeps its transcript reservation when the outcome is unknown and releases a definite refusal", async () => {
  const messageId = "550e8400-e29b-41d4-a716-4466554400a5";
  const makeFixture = (steerError) => {
    const released = [];
    const fixture = promptFixture(service([], []), "/repo", undefined, {
      steerError,
      bridge: {
        queue: { list: () => [] },
        reserveTranscriptMessageId: (_sessionId, id) => {
          let active = true;
          return () => { if (active) { active = false; released.push(id); } };
        },
      },
    });
    return { fixture, released };
  };
  const lost = makeFixture(new Error("steer response timeout"));
  await assert.rejects(lost.fixture.steer("hello", { messageId }), (error) =>
    error[STEERING_OUTCOME_UNKNOWN] === true);
  assert.deepEqual(lost.released, []);

  const ended = makeFixture(Object.assign(new Error("The target turn has ended"), { errorCode: "TURN_NOT_FOUND" }));
  await assert.rejects(ended.fixture.steer("hello", { messageId }), (error) =>
    error[STEERING_OUTCOME_UNKNOWN] === undefined);
  assert.deepEqual(ended.released, [messageId]);
});

test("unavailable selection rejects before regenerating history", async () => {
  const fixture = promptFixture(service([], []));
  await assert.rejects(fixture.prompt("/mcp:docs find API docs", { truncateFromMessageId: "previous" }), { errorCode: "COMPOSER_MCP_UNAVAILABLE" });
  assert(!fixture.calls.some(c => c.method === "session.truncateFrom"));
  assert.equal(fixture.sidecarCalls.length, 0);
});

test("native Pi cannot silently accept a Desktop-managed MCP selection", async () => {
  const fixture = promptFixture(service([record("docs")], [ready("docs")]));
  await assert.rejects(fixture.prompt("/mcp:docs find API docs", { sessionId: "native-pi:test" }), { errorCode: "COMPOSER_MCP_UNAVAILABLE" });
  assert.equal(fixture.sidecarCalls.length, 0);
});

for (const method of ["prompt", "steer"]) {
  test(`specific MCP tool selection reaches ${method} with exact identity`, async () => {
    const catalog = service([record("docs")], [ready("docs")]);
    const selected = (await catalog.buildComposerCommands("/repo")).find(c => c.mcpToolName);
    assert.equal(selected?.name, "mcp:docs:search");
    const fixture = promptFixture(catalog);
    await fixture[method](`/${selected.name} find API docs`);
    const sent = fixture.sidecarCalls.find(c => c.method === `agent.${method}`).params;
    assert.deepEqual(sent.mcpServerIds, ["docs"]);
    assert.deepEqual(sent.mcpToolNames, ["mcp_docs_search"]);
    assert.match(sent.content, /mcp_docs_search/);
  });
}

test("a removed tool fails before opening a turn even while its server is ready", async () => {
  const statuses = [ready("docs")];
  const catalog = service([record("docs")], statuses);
  assert((await catalog.buildComposerCommands("/repo")).some(c => c.name === "mcp:docs:search"));
  statuses[0].toolNames = ["replacement"];
  const fixture = promptFixture(catalog);
  await assert.rejects(fixture.prompt("/mcp:docs:search find API docs"), { errorCode: "COMPOSER_MCP_UNAVAILABLE" });
  assert(!fixture.calls.some(c => c.method === "session.beginTurn"));
});

test("cold composer discovery connects enabled MCP servers before the first prompt", async () => {
  const { UserMcpRuntime } = await import("../electron/main/user-mcp.ts");
  let connected = false;
  let calls = 0;
  const tools = [{ name: "search", inputSchema: { type: "object", properties: {} } }];
  const runtime = new UserMcpRuntime({ createClient: () => ({
    async connect() { connected = true; return tools; },
    isConnected: () => connected,
    getTools: () => connected ? tools : [],
    close() { connected = false; },
    async callTool() { calls++; return { content: [] }; },
  }) });
  const catalog = createComposerCommandService({
    plugins: { listLoaded: () => [], getSkills: () => [], getCommands: () => [] },
    agentExtensions: { allCommands: () => [] },
    activeUserSkills: async () => [], pluginActiveInProject: () => true,
    loadComposerTemplatesCached: async () => [], userMcp: runtime,
    refreshUserMcp: async (projectPath) => {
      assert.equal(projectPath, "/repo");
      runtime.setRecords([record("docs")]);
    },
  });
  try {
    assert.equal(runtime.statusFor("docs").state, "idle");
    const commands = await catalog.buildComposerCommands("/repo");
    assert(commands.some(command => command.name === "mcp:docs:search"));
    assert.equal(calls, 0, "discovery must not execute a tool");
    const fixture = promptFixture(catalog);
    await fixture.prompt("/mcp:docs:search find API docs");
    assert.deepEqual(fixture.sidecarCalls[0].params.mcpToolNames, ["mcp_docs_search"]);
  } finally { runtime.disposeAll(); }
});

test("remote workspace prompt and steering keep the remote path as MCP scope, never a local root", async () => {
  const templates = [];
  const mcpScopes = [];
  const remoteWorkspace = { hostKey: "ssh", path: "/remote/workspace" };
  const catalog = createComposerCommandService({
    plugins: { listLoaded: () => [], getSkills: () => [], getCommands: () => [] },
    agentExtensions: { allCommands: () => [] },
    activeUserSkills: async () => [], pluginActiveInProject: () => true,
    loadComposerTemplatesCached: async (root) => { templates.push(root); return []; },
    userMcp: {
      listRecords: () => [record("docs")],
      listStatuses: () => [ready("docs")],
      toolsForProject: async (project) => { mcpScopes.push(project); return []; },
    },
  });
  const selected = (await catalog.buildComposerCommands("/remote/workspace", { remoteWorkspace }))
    .find(c => c.kind === "mcp");
  const calls = [];
  const fixture = promptFixture({ buildComposerCommands: (project, options) => {
    calls.push({ project, remote: Boolean(options?.remote || options?.remoteWorkspace) });
    return catalog.buildComposerCommands(project, options);
  } }, "/remote/workspace", remoteWorkspace);
  await fixture.prompt(`/${selected.name} inspect`);
  await fixture.steer(`/${selected.name} inspect again`);
  assert.deepEqual(calls, [
    { project: "/remote/workspace", remote: true },
    { project: "/remote/workspace", remote: true },
  ]);
  assert.ok(templates.length >= 1 && templates.every(root => root === null),
    "local template lookup never sees the remote path");
  assert.ok(mcpScopes.length >= 1 && mcpScopes.every(scope => scope === "/remote/workspace"),
    "MCP scope follows the session project identity");
});

test("remote sessions scope MCP to their project identity and keep local lookups on null (#3351)", async () => {
  const calls = [];
  const remoteProject = "remote-project:target";
  const scoped = record("docs", { scope: { mode: "projects", projects: [remoteProject] } });
  const catalog = createComposerCommandService({
    plugins: { listLoaded: () => [], getSkills: () => [], getCommands: () => [] },
    agentExtensions: { allCommands: () => [] },
    activeUserSkills: async () => [], pluginActiveInProject: () => true,
    loadComposerTemplatesCached: async (root) => { calls.push({ templates: root }); return []; },
    refreshUserMcp: async (project, options) => calls.push({ refresh: project, remote: options?.remote }),
    userMcp: {
      listRecords: (project) => { calls.push({ records: project }); return [scoped]; },
      listStatuses: (project) => { calls.push({ statuses: project }); return [ready("docs")]; },
      toolsForProject: async (project) => { calls.push({ tools: project }); return []; },
    },
  });
  const commands = await catalog.buildComposerCommands(remoteProject, {
    remoteWorkspace: { hostKey: "ssh", path: "/srv/target" },
  });
  assert.ok(commands.some(command => command.name === "mcp:docs"));
  assert.ok(calls.filter(call => "templates" in call).every(call => call.templates === null));
  assert.deepEqual(calls.filter(call => "refresh" in call), [{ refresh: remoteProject, remote: true }]);
  assert.deepEqual(calls.filter(call => "tools" in call), [{ tools: remoteProject }]);
  assert.deepEqual(calls.filter(call => "statuses" in call), [{ statuses: remoteProject }]);
  assert.deepEqual(calls.filter(call => "records" in call), [{ records: remoteProject }]);

  calls.length = 0;
  const legacy = "/srv/legacy";
  await catalog.buildComposerCommands(legacy, { remoteWorkspace: { hostKey: "ssh", path: legacy } });
  assert.ok(calls.filter(call => "templates" in call).every(call => call.templates === null));
  assert.deepEqual(calls.filter(call => "refresh" in call), [{ refresh: legacy, remote: true }]);
  assert.deepEqual(calls.filter(call => "tools" in call), [{ tools: legacy }]);
});

test("remote sessions do not offer or expand the local-only visualize skill", async () => {
  const catalog = service([], []);
  const skillIds = (commands) => commands.flatMap((c) => c.kind === "skill" ? [c.skillId] : []);
  assert.ok(skillIds(await catalog.buildComposerCommands(null)).includes("pi-desktop/visualize"));
  assert.ok(!skillIds(await catalog.buildComposerCommands(null, { remote: true })).includes("pi-desktop/visualize"));
});

test("draft, session menu, prompt and steering resolve only the bound remote project skills", async () => {
  const projectPath = "remote-project:target";
  const remoteWorkspace = { hostKey: "host-b", path: "/same" };
  let menu;
  const templateRoots = [];
  const mcpRefreshes = [];
  let enabled = true;
  const activeUserSkills = async (root, binding) => {
    if (root === projectPath) assert.deepEqual(binding, remoteWorkspace);
    return enabled ? [{ id: root === projectPath ? "bound" : "draft", name: root }] : [];
  };
  const catalog = registerComposerIpc({
    registrar: { handle: (_, handler) => { menu = handler; } },
    optionalWorkspaceRoot: async () => "remote-project:draft",
    getComposerSession: async id => id === "target" ? { projectPath, remoteWorkspace } : undefined,
    plugins: { listLoaded: () => [], getSkills: () => [], getCommands: () => [] },
    agentExtensions: { allCommands: () => [] }, pluginActiveInProject: () => true,
    activeUserSkills,
    refreshUserMcp: async (root, options) => mcpRefreshes.push({ root, remote: options?.remote }),
    loadComposerTemplatesCached: async root => { templateRoots.push(root); return []; },
  });
  assert.equal((await menu()).commands.find(c => c.skillId === "draft")?.title, "remote-project:draft");
  const selected = (await menu({ sessionId: "target" })).commands.find(c => c.skillId === "bound");
  assert.equal(selected?.title, projectPath);
  await assert.rejects(menu({ sessionId: "gone" }));
  const input = `/${selected.name} inspect`;
  // The turn published the bound project's Skill; steering re-reads the catalog.
  const published = [{ id: "bound", name: projectPath }];
  const released = [];
  const fixture = promptFixture(catalog, projectPath, remoteWorkspace, {
    turnSkillSources: {
      published: (sessionId, turnId) => sessionId === "target" && turnId === "turn-1" ? published : [],
      current: activeUserSkills,
    },
    bridge: {
      queue: { list: () => [] },
      reserveTranscriptMessageId: (_sessionId, id) => () => released.push(id),
    },
  });
  await fixture.prompt(input);
  await fixture.steer(input);
  const prompt = fixture.calls.find(c => c.method === "session.appendMessage").params.message;
  const steer = fixture.sidecarCalls.find(c => c.method === "agent.steer").params.message;
  for (const row of [prompt, steer]) {
    assert.equal(row.command, input);
    assert.equal(row.skillMentions?.[0].id, "bound");
    assert.match(row.content, /"bound"/);
  }
  // A Skill the turn published but the catalog has since lost is refused,
  // never forwarded to the running turn as plain text.
  enabled = false;
  const steered = fixture.sidecarCalls.filter(c => c.method === "agent.steer").length;
  await assert.rejects(fixture.steer(input), { errorCode: "SKILL_SOURCE_CHANGED" });
  const deliveryId = "550e8400-e29b-41d4-a716-4466554400d2";
  await assert.rejects(fixture.steer(input, { [TRUSTED_STEERING_DELIVERY]: deliveryId }), {
    errorCode: "SKILL_SOURCE_CHANGED",
  });
  assert.ok(released.includes(deliveryId));
  assert.equal(fixture.sidecarCalls.filter(c => c.method === "agent.steer").length, steered);
  assert.ok(templateRoots.every(root => root === null));
  assert.ok(mcpRefreshes.length >= 1);
  assert.ok(mcpRefreshes.every(call => call.remote === true && call.root?.startsWith("remote-project:")));
  assert.ok(mcpRefreshes.some(call => call.root === projectPath));
});

test("a local session's menu keeps the window workspace its send path expands against", async () => {
  let menu;
  const roots = [];
  registerComposerIpc({
    registrar: { handle: (_, handler) => { menu = handler; } },
    optionalWorkspaceRoot: async () => "/work/window",
    // A temporary session has no project; a project session may differ from the window.
    getComposerSession: async id => (id === "temporary" ? {} : { projectPath: "/work/other" }),
    plugins: { listLoaded: () => [], getSkills: () => [], getCommands: () => [] },
    agentExtensions: { allCommands: () => [] }, pluginActiveInProject: () => true,
    activeUserSkills: async () => [],
    loadComposerTemplatesCached: async root => { roots.push(root); return []; },
  });
  await menu({ sessionId: "temporary" });
  await menu({ sessionId: "project" });
  await menu();
  assert.deepEqual(roots, ["/work/window", "/work/window", "/work/window"]);
});
