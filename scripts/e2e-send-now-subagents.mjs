#!/usr/bin/env node
// Production Composer queue, Main IPC, AgentHost, Rust Host and agent sidecar.
// Only model transport and launch configuration are fixtures; data is isolated.
// The harness persists steering echoes and settles Host turns; it does not
// replace coverage of the production outbox or rendered Electron UI.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { builtinModeRuns } from "../apps/desktop/test/helpers/builtin-mode-runs.mjs";
import { IPC, PROTOCOL_VERSION } from "../packages/shared/dist/index.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createAgentHostBridge } = await import("../apps/desktop/electron/main/agent-host-bridge.ts");
const { registerAgentIpc } = await import("../apps/desktop/electron/main/ipc/agent-ipc.ts");
const { createSessionCoordination } = await import("../apps/desktop/electron/main/runtime/session-coordination.ts");
const { createAsyncContinuationServices } = await import("../apps/desktop/electron/main/runtime/subagent-continuations.ts");
const { createPlanRuntime } = await import("../apps/desktop/electron/main/runtime/plans.ts");
// Rust's Windows known-folder lookup ignores HOME/USERPROFILE. Refuse before
// Host startup rather than risk touching real global agent documents.
if (process.platform === "win32") throw new Error("Send now E2E requires Linux/macOS HOME isolation; no Host or registry writes were attempted.");
const root = mkdtempSync(join(tmpdir(), "pi-send-now-e2e-"));
const dataDir = join(root, "data");
const homeDir = join(root, "home");
const projectPath = join(root, "project");
for (const path of [dataDir, homeDir, projectPath]) mkdirSync(path);
const env = {
  HOME: homeDir,
  USERPROFILE: homeDir,
  TMPDIR: root,
  PI_DESKTOP_DATA_DIR: dataDir,
  PI_DESKTOP_PLUGIN_MARKET_URL: "http://127.0.0.1:9/catalog.json",
  HTTP_PROXY: "",
  HTTPS_PROXY: "",
  ALL_PROXY: "",
  NO_PROXY: "127.0.0.1,localhost",
};
const host = new Host(resolveHostBinary(), dataDir, { env });
const events = [];
const requests = [];
const calls = [];
const held = new Map();
const abortedDelegates = new Set();
const observers = new Set();
const activeTurns = new Map();
const handlers = new Map();
const pending = new Map();
let child, lines, vite, bridge, provider, slice, state, sessionId;
let continuations, plans;
let appendGate = null;
let parentHeldResponse = null;
let ordinaryHandled = false;
let reportsHandled = false;
let eventWork = Promise.resolve();
let stderr = "";
let eventError;
const changed = () => { for (const check of [...observers]) check(); };
function until(predicate, label) {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer); observers.delete(check);
      error ? reject(error) : resolve();
    };
    const check = () => { if (eventError) finish(eventError); else if (predicate()) finish(); };
    const timer = setTimeout(() => finish(new Error(`${label}\n${stderr}\nLast request: ${JSON.stringify(requests.at(-1)?.messages).slice(-4000)}`)), 15_000);
    observers.add(check);
    check();
  });
}
function send(message) { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function rpc(method, params) {
  const id = randomUUID();
  calls.push(method);
  return new Promise((resolve, reject) => {
    const timeoutMs = method === "agent.prompt" ? 60_000 : 15_000;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout: ${method}\n${stderr}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}
function reply(res, delta, reason = "stop") {
  const base = { id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "fixture" };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: reason }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\n`);
  res.end("data: [DONE]\n\n");
}
async function respondModel(req, res) {
  let body = "";
  for await (const chunk of req) body += chunk;
  const payload = JSON.parse(body);
  requests.push(payload);
  const content = payload.messages.filter((message) => message.role === "user").at(-1)?.content;
  const lastUser = typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");
  const hasTaskReport = payload.messages.some((message) =>
    message.role === "tool" && String(message.tool_call_id ?? "").startsWith("subagent-completion-"));
  if (payload.model === "delegate-fixture") {
    const name = lastUser.includes("Delegate A fixture") ? "Delegate A fixture" : "Delegate B fixture";
    held.set(name, res);
    res.on("close", () => {
      if (!res.writableEnded) abortedDelegates.add(name);
      changed();
    });
  } else if (lastUser === "Ordinary follow-up.") {
    assert.equal(ordinaryHandled, false);
    assert.ok(reportsHandled && payload.messages.some(message => message.role === "assistant" &&
      JSON.stringify(message.content).includes("Both delegate reports received.")));
    ordinaryHandled = true;
    reply(res, { content: "Ordinary follow-up processed." });
  } else if (hasTaskReport) {
    assert.equal(reportsHandled, false);
    reportsHandled = true;
    reply(res, { content: "Both delegate reports received." });
  } else if (lastUser === "Start two delegates and wait.") {
    const started = payload.messages.some((message) => message.role === "tool");
    if (!started) {
      const toolCalls = ["A", "B"].map((name, index) => ({
        index, id: `delegate-${name}`, type: "function",
        function: { name: "Task", arguments: JSON.stringify({ agent: name === "A" ? "explorer" : "reviewer", task: `Delegate ${name} fixture` }) },
      }));
      reply(res, { tool_calls: toolCalls }, "tool_calls");
    } else {
      // Hold the first post-delegation parent request open while Send now is
      // exercised; the runtime keeps steering in the same turn once released.
      parentHeldResponse = res;
    }
  } else if (lastUser === "Correct the plan now.") {
    reply(res, { content: "Correction handled while delegates are running." });
  } else {
    assert.fail("Unexpected parent prompt");
  }
  changed();
}
const model = createServer((req, res) => {
  void respondModel(req, res).catch((error) => { eventError = error; res.destroy(); changed(); });
});
const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
async function finishTurn(id, reason, errorCode, options) {
  await plans.finishTurn(id, reason, errorCode, options);
  continuations.subagentContinuations.wake();
  changed();
}
async function ingest(envelope) {
  events.push(envelope);
  if (!envelope.parentToolCallId && envelope.event.type === "agent_end") {
    await finishTurn(envelope.sessionId, "completed", undefined, { turnId: envelope.turnId });
  } else {
    bridge?.ingest(envelope);
  }
  if (envelope.event.type === "message_end" && envelope.event.message.role === "user" && envelope.event.message.steering) {
    if (appendGate) await appendGate;
    await host.call("session.appendMessage", { sessionId: envelope.sessionId, turnId: envelope.turnId, message: envelope.event.message });
    bridge?.ingest({
      ...envelope,
      event: {
        type: "user_message_persisted",
        optimisticMessageId: envelope.event.message.id,
        message: envelope.event.message,
      },
    });
  }
  changed();
}
const invoke = (channel, args) => {
  const handler = handlers.get(channel);
  assert.equal(typeof handler, "function", `Missing production Main handler: ${channel}`);
  return handler(...args);
};
const previousWindow = globalThis.window;
try {
  await host.start(PROTOCOL_VERSION);
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  provider = { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
    apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"] };
  child = spawn(process.execPath, [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))], { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-8000); });
  lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "host.proxy") {
      void host.call(message.params.method, message.params.params).then(
        (result) => send({ id: message.id, result }),
        (error) => send({ id: message.id, error: { code: -32000, message: error.message, data: { errorCode: error.errorCode } } }),
      );
    } else if (message.id != null) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id); clearTimeout(entry.timer);
      message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result);
    } else if (message.method === "subagent.deliveriesReady") {
      continuations?.subagentContinuations.wake();
    } else if (message.method === "agent.event") {
      eventWork = eventWork.then(() => ingest(message.params)).catch((error) => { eventError = error; changed(); });
    }
  });
  const sidecar = { call: rpc, setProjectInstructionRoot() {}, clearProjectInstructionRoot() {}, clearVendorAuthBindings() {} };
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => bridge,
    logger: { app() {} }, dataDir, activeTurns, completionNoticeTurns: new Set(), activeTurnUsages: new Map(),
    vendorOAuth: { async resolveAuth() { throw new Error("Fixture does not use OAuth"); } },
    agentExtensions: { cancelPrompts() {} }, cancelSessionTools() {},
    modeRuns: builtinModeRuns,
    persistenceOutbox: { async flush() {}, async hasPendingMessage() { return false; } },
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    acquireSessionOperation: coordination.acquireSessionOperation, isTurnDispatchable: coordination.isTurnDispatchable,
    lockAbortReason: coordination.lockAbortReason, recordTurnStart: coordination.recordTurnStart, finishTurn,
    async resolveAgentRuntimeLaunch(id) {
      return { providerId: provider.id, modelId: provider.modelId, projectPath,
        sidecarParams: { sessionId: id, mode: "agent", provider, projectPath, thinkingLevel: "off",
          commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
          subagentProviders: { "fixture/delegate-fixture": { ...provider, modelId: "delegate-fixture" } },
          subagents: ["explorer", "reviewer"].map((name) => ({ name, description: "Local fixture delegate", tools: ["Read"],
            prompt: "Answer the fixture task.", source: "builtin", model: { providerId: "fixture", modelId: "delegate-fixture" } })) } };
    },
    emitAgentEvent: (envelope) => bridge?.ingest(envelope), setNotificationViewingSessionId() {},
    async optionalWorkspaceRoot() { return projectPath; },
    composerCommandService: { async buildComposerCommands() { return []; } }, async loadComposerTemplatesCached() { return []; },
    async finishApprovedExecution() {}, async dispatchApprovedPlan() {}, async dispatchExecutionForProposal() {},
  });
  bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => host, invoke,
    isSessionBusy: coordination.isSessionBusy, log() {},
    // The acknowledgement arrives asynchronously after the persisted echo;
    // wake observation waits on queue notifications instead of polling.
    onQueueChange: (event) => { slice?.applyQueueChanged(event); changed(); } });
  await bridge.agentHost.start();
  continuations = createAsyncContinuationServices({
    getSidecar: () => sidecar, getHost: () => host,
    start: (id, origin) => bridge.startBackgroundContinuation(id, origin),
    isQuitting: () => false, log: assert.fail, getLocale: () => "en", sendToast: assert.fail,
    onSessionDrained: id => void bridge.requests.reconcile(id),
  });
  plans = createPlanRuntime({
    runtimeState: { host, agentHostBridge: bridge }, coordination,
    planState: { approvedExecutionDrain: null }, logger: { app: assert.fail },
    scheduledRunsBySession: new Map(), activeToolCalls: new Map(), planSubmissionTurnIds: new Set(),
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(), approvedExecutionTurns: new Map(),
    startedApprovedExecutions: new Set(), finishedApprovedExecutions: new Set(), dispatchingApprovedExecutions: new Set(),
    inFlightExecutionFinishes: new Set(), pendingExecutionFinishes: new Map(),
    announceTurnEnded() {}, sendToRenderer() {}, emitAgentEvent: assert.fail,
    acquireSessionOperation: coordination.acquireSessionOperation, isQuitting: () => false,
    hasPendingBackgroundWork: continuations.hasPendingBackgroundWork,
  });
  sessionId = (await host.call("session.create", { title: "Send now fixture", mode: "agent", projectPath })).session.id;
  if (process.argv.includes("--auto")) await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
  vite = await createViteServer({ root: fileURLToPath(new URL("../apps/desktop", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] } });
  globalThis.window = { piDesktop: { invoke: async (channel, ...args) => ({ ok: true, data: await invoke(channel, args) }) } };
  const { createQueueSlice } = await vite.ssrLoadModule("/src/stores/slices/queue-slice.ts");
  state = { activeSessionId: sessionId, sessions: [{ id: sessionId, source: "desktop" }],
    queuedPrompts: {}, runningSessions: { [sessionId]: true }, pendingPlans: {}, showToast: assert.fail };
  slice = createQueueSlice({ get: () => state,
    set: (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
    runtime: { sessionModeSelections: new Map() }, promptAttachmentsFromDraft: () => [] });
  Object.assign(state, slice);
  await invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Start two delegates and wait." }]);
  await until(() => parentHeldResponse !== null && held.size === 2, "Parent did not reach its second model request with two live delegates");
  const originalTurnId = activeTurns.get(sessionId);
  assert.ok(originalTurnId, "the parent turn must be active before Send now");
  assert.equal(await slice.enqueuePrompt("Ordinary follow-up."), true);
  assert.equal(await slice.enqueuePrompt("Correct the plan now."), true);
  const correction = state.queuedPrompts[sessionId].find((entry) => entry.content === "Correct the plan now.");
  assert.ok(correction);
  let releaseAppend;
  appendGate = new Promise((resolve) => { releaseAppend = resolve; });
  await slice.sendQueuedNow(correction.id);
  await until(() => events.some((entry) => entry.event.type === "message_end" &&
    entry.event.message.role === "user" && entry.event.message.steering === true &&
    entry.event.message.content === "Correct the plan now."), "Send now steering message_end was not observed");
  assert.ok(
    bridge.queue.list(sessionId).some((entry) => entry.id === correction.id),
    "Send now left the in-memory queue before its transcript append was confirmed",
  );
  assert.ok(
    (await host.call("session.queueList", { sessionId })).entries.some((entry) => entry.id === correction.id),
    "Send now left the durable queue before its transcript append was confirmed",
  );
  releaseAppend();
  appendGate = null;
  await until(() => !bridge.queue.list(sessionId).some((entry) => entry.id === correction.id), "Send now delivery was not acknowledged");
  assert.equal(activeTurns.get(sessionId), originalTurnId);
  assert.equal(held.size, 2);
  assert.equal(abortedDelegates.size, 0);
  assert.equal(calls.includes("agent.stop"), false);
  assert.equal(calls.includes("agent.abort"), false);
  assert.deepEqual(bridge.queue.list(sessionId).map((entry) => entry.content), ["Ordinary follow-up."]);
  const durableQueue = await host.call("session.queueList", { sessionId });
  assert.deepEqual(durableQueue.entries.map((entry) => entry.content), ["Ordinary follow-up."]);
  const history = await host.call("session.get", { id: sessionId });
  assert.equal(history.session.messages.filter((entry) => entry.content === "Correct the plan now.").length, 1);
  console.log("PASS Send now: current turn handles correction; both delegates remain running; ordinary input remains durably queued");

  // Release the held parent model response. The runtime consumes the steering
  // correction in the same turn before emitting agent_end.
  reply(parentHeldResponse, { content: "Delegates started." });
  parentHeldResponse = null;
  await until(() => events.some((entry) => entry.event.type === "message_end" &&
    entry.event.message.content === "Correction handled while delegates are running."), "The steering correction was not answered in the same turn");
  assert.ok(
    requests.some((request) => request.model === "fixture" && request.messages.some((message) =>
      message.role === "user" && String(message.content).includes("Correct the plan now."))),
    "The correction reached the parent model context",
  );
  assert.equal(held.size, 2);
  assert.equal(abortedDelegates.size, 0);

  await until(() => !activeTurns.has(sessionId), "Parent turn did not settle");
  assert.equal(bridge.requests.waiting(sessionId), true);
  assert.equal(ordinaryHandled, false);
  assert.deepEqual(bridge.queue.list(sessionId).map(entry => entry.content), ["Ordinary follow-up."]);
  assert.deepEqual((await host.call("session.queueList", { sessionId })).entries.map(entry => entry.content), ["Ordinary follow-up."]);
  assert.equal(held.size, 2);
  assert.equal(abortedDelegates.size, 0);

  // Releasing both delegates merges their reports into one automatic
  // TaskReport continuation turn.
  for (const [name, res] of held) reply(res, { content: `${name} completed successfully.` });
  await until(() => reportsHandled && events.some((entry) => entry.event.type === "message_end" &&
    entry.event.message.content === "Both delegate reports received."), "Subagent reports did not trigger the automatic continuation");
  await until(() => ordinaryHandled && events.some((entry) => entry.event.type === "message_end" &&
    entry.event.message.content === "Ordinary follow-up processed."), "Ordinary follow-up did not run after report delivery");
  await until(() => !activeTurns.has(sessionId), "Ordinary follow-up turn did not settle");
  assert.equal(bridge.requests.waiting(sessionId), false);
  await eventWork;
  assert.equal(abortedDelegates.size, 0);
  assert.equal(bridge.queue.list(sessionId).length, 0);
  assert.equal((await host.call("session.queueList", { sessionId })).entries.length, 0);
  const parentRequests = requests.filter((entry) => entry.model === "fixture");
  const reportRequests = parentRequests.filter(entry => entry.messages.at(-1)?.role === "tool" &&
    entry.messages.at(-1).tool_call_id?.startsWith("subagent-completion-"));
  assert.equal(reportRequests.length, 1, "delegate reports must merge into one continuation turn");
  const reportText = JSON.stringify(reportRequests[0].messages);
  assert.ok(reportText.includes("Delegate A fixture completed successfully."), "Delegate A report was not delivered");
  assert.ok(reportText.includes("Delegate B fixture completed successfully."), "Delegate B report was not delivered");
  assert.equal(parentRequests.length, 5, "unexpected number of parent model requests");
  console.log("PASS Send now: correction stays in the active turn; both delegate reports merge into one TaskReport continuation; FIFO input runs once");
} finally {
  continuations?.dispose();
  bridge?.requests.dispose();
  globalThis.window = previousWindow;
  await vite?.close();
  for (const entry of pending.values()) clearTimeout(entry.timer);
  lines?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve)); child.kill(); await exited;
  }
  for (const res of held.values()) if (!res.writableEnded) res.destroy();
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  await host.stop();
  rmSync(root, { recursive: true, force: true });
}
