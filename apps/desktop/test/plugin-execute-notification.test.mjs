import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createHostRuntime } = await import("../electron/main/runtime/host.ts");
const { recordActiveBackgroundSubagents } = await import("../electron/main/runtime/background-subagent-registry.ts");
const { toolBinding } = await import("../electron/main/runtime/tool-binding.ts");
const { UserMcpRuntime } = await import("../electron/main/user-mcp.ts");
const { McpServerClient } = await import("../electron/main/plugin-mcp.ts");
const { startSessionServer } = await import("./helpers/mcp-session-server.mjs");
const { createSessionCoordination } = await import(
  "../electron/main/runtime/session-coordination.ts"
);

// `plugins.execute` crosses a language boundary: host-core writes the payload in
// Rust, the main process reads it back by field name, and nothing type-checks the
// two against each other. A field dropped from the Rust side is invisible to
// every other check — the receiver throws on the first missing name, the tool
// never runs, and host-core waits out its RPC timeout. So read the field list
// from the Rust source and drive the real receiver with it. The payload is
// assembled by the `build_plugin_execute_payload` helper in `experts_rpc.rs`
// and emitted as a `plugins.execute` notification from `rpc/mod.rs`.
const rustSource = readFileSync(
  join(here, "..", "..", "..", "crates", "host-core", "src", "rpc", "mod.rs"),
  "utf8",
);
const rustPayloadSource = readFileSync(
  join(here, "..", "..", "..", "crates", "host-core", "src", "rpc", "experts_rpc.rs"),
  "utf8",
);

/**
 * Field names of the `plugins.execute` notification payload, taken from the
 * `json!({ ... })` literal in host-core's payload builder. Brace matching
 * ignores nesting; the payload holds no braces inside strings or comments, so
 * a simple depth count is enough and any future nesting still keeps the
 * top-level names correct.
 */
function pluginExecutePayloadFields(source) {
  const notification = rustSource.indexOf('"plugins.execute"');
  assert.ok(notification >= 0, "the plugins.execute notification is gone");
  const builder = source.indexOf("fn build_plugin_execute_payload(");
  assert.ok(builder >= 0, "the plugins.execute payload builder is gone");
  const literal = source.indexOf("json!({", builder);
  assert.ok(literal >= 0, "the plugins.execute payload literal is gone");
  const open = source.indexOf("{", literal);
  let depth = 0;
  let end = -1;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  assert.ok(end > open, "the plugins.execute payload literal is unbalanced");
  return [...source.slice(open + 1, end).matchAll(/^\s*"([A-Za-z][A-Za-z0-9]*)":/gm)].map(
    (match) => match[1],
  );
}

const FIELDS = pluginExecutePayloadFields(rustPayloadSource);

const SESSION_ID = "session-1";
const TURN_ID = "turn-1";

const VALUE_BY_FIELD = {
  executionId: "exec-1",
  sessionId: SESSION_ID,
  turnId: TURN_ID,
  toolCallId: "call-1",
  toolName: "demo_echo",
  args: { message: "hello" },
  mode: "agent",
  planSafeActions: [],
};

const TOOL_NAME = VALUE_BY_FIELD.toolName;

/**
 * The dispatch gate is the real coordination instance in the main process, and
 * whether a call may run depends on the identity it carries, so the fixture
 * builds the real instance instead of stubbing `isTurnDispatchable`: a stub would
 * decide that question itself. `activeTurn` seeds the session's live turn;
 * leaving it out models a session whose turn has already ended.
 */
function fixture({ activeTurn, registrations, callMcp, sessionProjects = new Map() } = {}) {
  const calls = [];
  const invocations = [];
  const mcpInvocations = [];
  let notification = null;

  const activeTurns = new Map();
  if (activeTurn !== undefined) activeTurns.set(SESSION_ID, activeTurn);
  const coordination = createSessionCoordination({
    activeTurns,
    getMainWindow: () => null,
    getViewingSessionId: () => null,
  });

  const host = {
    onNotification: (handler) => {
      notification = handler;
    },
    onExit() {},
    async call(method, params) {
      calls.push({ method, params });
      return {};
    },
  };

  const runtimeState = { host, sidecar: {}, agentHostBridge: null };
  const runtime = createHostRuntime({
    // The notification handler ignores anything from a host generation that is
    // no longer current, so the fake must be the live one.
    runtimeState,
    dataDir: "/tmp/pi-desktop-test",
    logger: { app() {}, child: () => ({ app() {} }), flushChild() {} },
    persistenceOutbox: { size: () => 0, flush: async () => undefined },
    activeToolCalls: new Map(),
    activeToolCallKey: (sessionId, toolCallId) => `${sessionId}:${toolCallId}`,
    sessionProjects,
    plugins: {
      getTools: () => registrations ?? [
        {
          fullName: TOOL_NAME,
          pluginId: "demo",
          execute: async (args, ctx) => {
            invocations.push({ args, ctx });
            return { echoed: true };
          },
        },
      ],
      drainToasts: () => [],
    },
    userMcp: { callTool: callMcp ?? (async (name) => { mcpInvocations.push(name); return null; }) },
    pluginActiveInProject: () => true,
    sendToRenderer() {},
    emitAgentEvent() {},
    togglePluginLauncher: async () => undefined,
    finishTurn: async () => undefined,
    isTurnDispatchable: coordination.isTurnDispatchable,
    finishApprovedExecution: async () => undefined,
    activeTurns,
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    importLegacyScheduled: async () => undefined,
    superviseRestart: async () => undefined,
    isQuitting: () => false,
    ensureSystemProxyRelay: async () => "socks5://system-auto:test@127.0.0.1:1",
  });
  runtime.wireHost(host);

  return {
    calls,
    invocations,
    mcpInvocations,
    report: (subagents) => recordActiveBackgroundSubagents(runtimeState, { sessionId: SESSION_ID, subagents }),
    stop: () => coordination.lockAbortReason(SESSION_ID, TURN_ID),
    notify: (method, params) => notification(method, params),
  };
}

function fullPayload() {
  return Object.fromEntries(FIELDS.map((field) => [field, VALUE_BY_FIELD[field]]));
}

function payloadWithout(missing) {
  return Object.fromEntries(
    FIELDS.filter((field) => field !== missing).map((field) => [field, VALUE_BY_FIELD[field]]),
  );
}

async function dispatch(f, payload) {
  f.notify("plugins.execute", payload);
  await setImmediate();
  await setImmediate();
  return f.calls.filter((call) => call.method === "plugins.resolveExecution");
}

function assertRefused(resolved, expectedExecutionId) {
  assert.equal(resolved.length, 1, "host-core must be answered exactly once");
  assert.equal(resolved[0].params.ok, false, "the call must be refused");
  assert.equal(resolved[0].params.errorCode, "TOOL_TURN_CANCELLED");
  assert.equal(resolved[0].params.executionId, expectedExecutionId);
}

test("the host-core notification carries every field the receiver reads", () => {
  for (const field of ["executionId", "sessionId", "toolCallId", "toolName", "args", "turnId", "mode"]) {
    assert.ok(FIELDS.includes(field), `plugins.execute no longer sends ${field}`);
  }
  assert.equal(
    FIELDS.filter((field) => field === "turnId").length,
    1,
    "the turn identity must be sent exactly once",
  );
});

for (const mode of ["ptc", "agent"]) test(`${mode} scripts reject replaced plugins after approval and can retry`, async () => {
  assert.ok(FIELDS.includes("ptcBinding"));
  const modes = [];
  const registration = { fullName: TOOL_NAME, pluginId: "demo", execute: async (_args, ctx) => { modes.push(ctx.mode); } };
  const binding = toolBinding(registration, null, TOOL_NAME);
  const replacement = { ...registration };
  for (const [current, ptcBinding, ok] of [
    [registration, binding, true], [replacement, binding, false],
    [replacement, toolBinding(replacement, null, TOOL_NAME), true],
    [registration, toolBinding(registration, "/other", TOOL_NAME), false],
  ]) {
    const harness = fixture({ activeTurn: TURN_ID, registrations: [current] });
    const [resolution] = await dispatch(harness, { ...fullPayload(), mode, ptcBinding });
    assert.equal(resolution.params.ok, ok);
    if (!ok) assert.equal(resolution.params.errorCode, "TOOL_NOT_FOUND");
  }
  assert.deepEqual(modes, ["agent", "agent"]);
});

for (const mode of ["ptc", "agent"]) test(`${mode} scripts preserve cancellation for late plugin and MCP notifications`, async () => {
  for (const toolName of [TOOL_NAME, "mcp_notes_echo"]) {
    const registration = { fullName: TOOL_NAME, pluginId: "demo", execute: assert.fail };
    const harness = fixture({ activeTurn: "next-turn", registrations: [registration] });
    const payload = { ...fullPayload(), mode, toolName, ptcBinding: toolBinding(registration, null, toolName) };
    const resolved = await dispatch(harness, payload);
    assertRefused(resolved, payload.executionId);
    assert.equal(resolved[0].params.content.error, `turn ${TURN_ID} is no longer dispatchable`);
    assert.deepEqual(harness.invocations, []);
    assert.deepEqual(harness.mcpInvocations, []);
  }
});

for (const mode of ["ptc", "agent"]) test(`${mode} scripts discard plugin and MCP replies that race Stop`, async () => {
  for (const toolName of [TOOL_NAME, "mcp_notes_echo"]) {
    for (const outcome of ["success", "abort"]) {
      const started = Promise.withResolvers();
      const pending = Promise.withResolvers();
      const execute = () => { started.resolve(); return pending.promise; };
      const registration = { fullName: TOOL_NAME, pluginId: "demo", execute };
      const harness = fixture({ activeTurn: TURN_ID, registrations: [registration], callMcp: execute });
      const payload = { ...fullPayload(), mode, toolName, ptcBinding: toolBinding(registration, null, toolName) };
      harness.notify("plugins.execute", payload);
      await started.promise;
      harness.stop();
      assert.ok(!harness.calls.some(call => call.method === "plugins.resolveExecution"));
      if (outcome === "success") pending.resolve({ delivered: true });
      else pending.reject(Object.assign(new Error("cancelled"), { code: "PLUGIN_TOOL_ABORTED" }));
      await setImmediate();
      assertRefused(harness.calls.filter(call => call.method === "plugins.resolveExecution"), payload.executionId);
    }
  }
});

for (const change of ["stop", "move", "stop-unbound", "stop-delegate"]) test(`no MCP dispatch after ${change} during connection`, { timeout: 5000 }, async context => {
  const server = await startSessionServer(context);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let paused = false;
  const mcp = new UserMcpRuntime({
    createClient: config => new McpServerClient(config),
    oauth: {
      hasOAuth: async () => false,
      getValidAccessToken: async () => {
        if (paused) { entered.resolve(); await release.promise; }
        return null;
      },
    },
  });
  context.after(() => mcp.disposeAll());
  const sessionProjects = new Map([[SESSION_ID, "/project"]]);
  mcp.setRecords([{ id: "notes", label: "Notes", transport: "http", url: server.url, enabled: true,
    scope: { mode: "global", projects: [] } }], "/project");
  const [tool] = await mcp.toolsForProject("/project");
  let settled = Promise.withResolvers();
  const delegated = change === "stop-delegate";
  const harness = fixture({ activeTurn: delegated ? undefined : TURN_ID, sessionProjects,
    callMcp: (...args) => mcp.callTool(...args).finally(settled.resolve) });
  const worker = { delegationId: "worker", taskTurnId: TURN_ID, status: "running", agentName: "audit" };
  const sibling = { ...worker, delegationId: "sibling" };
  if (delegated) harness.report([worker, sibling]);
  paused = true;
  const payload = {
    ...fullPayload(),
    mode: change === "stop" ? "ptc" : "agent",
    toolName: tool.fullName,
    ...(delegated ? { backgroundSubagent: true, backgroundDelegationId: worker.delegationId } : {}),
    ...(change === "stop" || change === "move" ? { ptcBinding: tool.binding } : {}),
  };
  harness.notify("plugins.execute", payload);
  await entered.promise;
  if (change === "move") sessionProjects.set(SESSION_ID, "/other");
  else if (delegated) harness.report([{ ...worker, stopRequested: true }, sibling]);
  else harness.stop();
  release.resolve();
  await settled.promise;
  await setImmediate();
  assert.equal(server.executions.length, 0);
  assertRefused(harness.calls.filter(call => call.method === "plugins.resolveExecution"), payload.executionId);
  if (delegated) {
    paused = false;
    settled = Promise.withResolvers();
    harness.notify("plugins.execute", { ...payload, executionId: "exec-2", backgroundDelegationId: sibling.delegationId });
    await settled.promise;
    await setImmediate();
    assert.equal(server.executions.length, 1);
    assert.equal(harness.calls.find(call => call.params.executionId === "exec-2").params.ok, true);
  }
});

test("PTC cannot fall back to an unbound plugin call", async () => {
  const [resolution] = await dispatch(fixture({ activeTurn: TURN_ID }), { ...fullPayload(), mode: "ptc" });
  assert.equal(resolution.params.errorCode, "TOOL_NOT_FOUND");
});

test("the live turn's payload runs the plugin tool and is answered", async () => {
  const f = fixture({ activeTurn: TURN_ID });
  const payload = fullPayload();

  const resolved = await dispatch(f, payload);

  assert.equal(resolved.length, 1, "host-core must be answered exactly once");
  assert.equal(
    resolved[0].params.ok,
    true,
    `the tool must run: ${JSON.stringify(resolved[0].params)}`,
  );
  assert.equal(resolved[0].params.executionId, payload.executionId);

  assert.equal(f.invocations.length, 1, "the plugin tool must be executed once");
  assert.deepEqual(f.invocations[0].args, payload.args);
  // The turn identity travels with the call, so a plugin can scope the work it
  // started to the turn `session:turnEnded` will name.
  assert.equal(f.invocations[0].ctx.turnId, payload.turnId);
  assert.equal(f.invocations[0].ctx.sessionId, payload.sessionId);
  assert.equal(f.invocations[0].ctx.toolCallId, "call-1");
  assert.equal(f.invocations[0].ctx.agentId, undefined);
});

test("a root call cannot infer IDs from arguments or transport metadata", async () => {
  const f = fixture({ activeTurn: TURN_ID });
  await dispatch(f, { ...fullPayload(), toolCallId: undefined, backgroundDelegationId: "unverified",
    args: { agentId: "spoof", toolCallId: "spoof" } });
  assert.equal(f.invocations[0].ctx.agentId, undefined);
  assert.equal(f.invocations[0].ctx.toolCallId, undefined);
});

// A turn that no longer owns the session was already settled: its cancel lock is
// gone and its `session:turnEnded` has been announced, so nothing may start work
// on its behalf. The refusal is answered on the original execution id, otherwise
// host-core waits out its RPC timeout.
test("a payload naming a turn that no longer owns the session is refused", async () => {
  const f = fixture({ activeTurn: "turn-elsewhere" });
  const payload = fullPayload();

  assertRefused(await dispatch(f, payload), payload.executionId);
  assert.equal(f.invocations.length, 0, "a settled turn must not start a plugin side effect");
});

test("a payload for a turn that already ended is refused", async () => {
  // No live turn at all: the session's record was released when its
  // `session:turnEnded` went out.
  const f = fixture();
  const payload = fullPayload();

  assertRefused(await dispatch(f, payload), payload.executionId);
  assert.equal(f.invocations.length, 0);
});

// host-core types the turn identity as optional (`ToolsExecuteParams.turn_id`),
// but a call that names no turn cannot be attributed to one: main cannot tell it
// apart from a call belonging to a turn that already ended, and any resource it
// started could never be related to that turn's `session:turnEnded`. So the gate
// stays closed and the caller gets a failure instead of a silent new turn.
test("a payload without a turn identity is refused rather than executed", async () => {
  // The session's turn is live on purpose: the refusal must come from the missing
  // identity, not from an idle session.
  const f = fixture({ activeTurn: TURN_ID });
  const payload = payloadWithout("turnId");

  assertRefused(await dispatch(f, payload), payload.executionId);
  assert.equal(
    f.invocations.length,
    0,
    "a call that names no turn must not start a plugin side effect",
  );
});

test("a payload without a session identity is refused on the same grounds", async () => {
  const f = fixture({ activeTurn: TURN_ID });
  const payload = payloadWithout("sessionId");

  assertRefused(await dispatch(f, payload), payload.executionId);
  assert.equal(f.invocations.length, 0);
});

test("an unbound MCP call cannot use a stale turn with or without the background marker", async () => {
  for (const backgroundSubagent of [false, true]) {
    const harness = fixture({ sessionProjects: new Map([[SESSION_ID, "/project"]]) });
    const payload = { ...fullPayload(), toolName: "mcp_demo", backgroundSubagent };
    assertRefused(await dispatch(harness, payload), payload.executionId);
    assert.deepEqual(harness.mcpInvocations, []);
  }
});

test("only the running delegate can dispatch after its parent ends, not a stopping sibling", async () => {
  const sessionProjects = new Map([[SESSION_ID, null]]);
  const running = { delegationId: "worker", taskTurnId: TURN_ID, status: "running", agentName: "audit" };
  const payload = { ...fullPayload(), backgroundSubagent: true, backgroundDelegationId: "worker" };
  for (const toolName of [TOOL_NAME, "mcp_demo"]) {
    for (const id of ["stopping", "unknown", undefined]) {
      const harness = fixture({ sessionProjects });
      harness.report([running, { ...running, delegationId: "stopping", stopRequested: true }]);
      assertRefused(await dispatch(harness, { ...payload, toolName, backgroundDelegationId: id }), payload.executionId);
      assert.deepEqual([...harness.invocations, ...harness.mcpInvocations], []);
    }
    const live = fixture({ sessionProjects });
    live.report([running]);
    const [resolution] = await dispatch(live, { ...payload, toolName });
    assert.equal(resolution.params.ok, true);
    if (toolName === TOOL_NAME) {
      const { sessionId, turnId, agentId, toolCallId } = live.invocations[0].ctx;
      assert.deepEqual({ sessionId, turnId, agentId, toolCallId }, {
        sessionId: SESSION_ID, turnId: TURN_ID, agentId: running.delegationId, toolCallId: "call-1",
      });
    }
    const removed = fixture();
    removed.report([running]);
    assertRefused(await dispatch(removed, { ...payload, toolName }), payload.executionId);
  }
});

test("an mcprefixed tool keeps its own path", async () => {
  const f = fixture({ activeTurn: TURN_ID });
  const payload = { ...fullPayload(), toolName: "mcp_demo" };

  const resolved = await dispatch(f, payload);

  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].params.ok, true);
  assert.equal(f.invocations.length, 0, "an mcp tool never reaches the plugin runtime");
  assert.deepEqual(f.mcpInvocations, [payload.toolName]);
});
