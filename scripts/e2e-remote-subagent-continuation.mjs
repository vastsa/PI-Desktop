// Production Main admission, parent/worker runtimes, scheduler and Rust storage.
// Fixtures supply the model, in-process sidecar transport, launch metadata
// and session-operation lock. No SSH connection or remote tool is required.
import assert from "node:assert/strict";
import { register } from "node:module";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createAgentHostBridge } = await import("../apps/desktop/electron/main/agent-host-bridge.ts");
const { registerAgentIpc } = await import("../apps/desktop/electron/main/ipc/agent-ipc.ts");
const { IPC } = await import("../packages/shared/dist/index.js");
const { DesktopAgentRuntime } = await import("../packages/agent-runtime/dist/runtime.js");
const { Host, resolveHostBinary } = await import("./e2e/host.mjs");
const { createSession, configureSession, beginTurn, endTurn } = await import("./e2e/session.mjs");
const { SubagentScheduler } = await import("../packages/agent-runtime/dist/subagent-scheduler.js");
const { createSubagentContinuationCoordinator } = await import("../apps/desktop/electron/main/runtime/subagent-continuations.ts");
const scratch = await mkdtemp(join(tmpdir(), "remote-report-"));
const host = new Host(resolveHostBinary(), join(scratch, "data"), { quiet: true });
const handlers = new Map(),
  activeTurns = new Map(),
  errors = [],
  events = [];
let runtime,
  coordinator,
  continuationRun,
  round = 0,
  fixtureFailure;
const releaseWorker = Promise.withResolvers();
let workers = 0;
async function respond(messages) {
  const user = messages.findLast((message) => message.role === "user");
  if (JSON.stringify(user?.content)?.includes("Worker question")) {
    assert.equal(++workers, 1);
    await releaseWorker.promise;
    return { content: "remote-result-42" };
  }
  switch (round++) {
    case 0:
      return {
        tool_calls: [
          {
            index: 0,
            id: "delegate",
            type: "function",
            function: {
              name: "Task",
              arguments: JSON.stringify({ agent: "explorer", task: "Worker question", description: "inspect" }),
            },
          },
        ],
      };
    case 1:
      return { content: "Waiting for the worker." };
    case 2:
      assert.equal(messages.at(-1).role, "tool");
      assert.match(messages.at(-1).content, /remote-result-42/);
      return { content: "Remote report received." };
    default:
      throw new Error("Duplicate parent prompt");
  }
}
const provider = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const delta = { role: "assistant", ...(await respond(body.messages)) };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (value, finish_reason = null) =>
      res.write(
        `data: ${JSON.stringify({ id: `fixture-${round}-${workers}`, object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: value, finish_reason }] })}\n\n`,
      );
    chunk(delta);
    chunk({}, delta.tool_calls ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  } catch (error) {
    fixtureFailure = error;
    res.writeHead(400);
    res.end(String(error));
  }
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
try {
  await host.start();
  const remote = { hostKey: "fixture", path: "/srv/fixture" };
  const { group } = await host.call("project.group.createRemote", { name: "Remote fixture", remote });
  const owner = await createSession(host, group.primaryPath, "Remote continuation");
  await configureSession(host, owner, "agent", "auto");
  const sessionId = owner.id;
  const read = async () => (await host.call("session.get", { id: sessionId })).session;
  const { remoteWorkspace } = await read();
  assert.deepEqual(remoteWorkspace, remote);
  const first = await beginTurn(host, sessionId);
  await host.call("session.appendMessage", {
    sessionId,
    turnId: first,
    message: { id: "original", role: "user", content: "Check remotely", createdAt: new Date().toISOString() },
  });
  const scheduler = new SubagentScheduler({ onDeliveriesReady: () => coordinator.wake() });
  const reportRows = async () => (await read()).messages.filter((m) => m.toolResult?.details?.automaticSubagentCompletion);
  const { effective: commandShell } = await host.call("commandShells.list");
  const providerConfig = {
    id: "fixture",
    name: "Local deterministic fixture",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
    modelId: "fixture",
    apiKey: "",
    authKind: "none",
    apiStyle: "chat_completions",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
  };
  const sidecar = {
    setProjectInstructionRoot() {},
    async call(method, params) {
      switch (method) {
        case "agent.listPendingSubagentDeliveries":
          return { sessions: scheduler.listPendingDeliveries() };
        case "agent.claimSubagentDeliveries":
          return { deliveries: scheduler.claimDeliveries(sessionId, params.ids) };
        case "agent.requeueSubagentDeliveries":
          scheduler.requeueDeliveries(sessionId, params.deliveries);
          return { ok: true };
        case "agent.ackSubagentDeliveries":
          assert.equal(params.sessionId, sessionId);
          assert.deepEqual(params.ids, [record.delegationId]);
          assert.equal((await reportRows()).length, 1);
          events.push("ack");
          return { acknowledged: scheduler.ackDeliveries(sessionId, params.ids) };
        case "agent.prompt": {
          const [row] = await reportRows();
          assert.equal(row.turnId, params.turnId);
          assert.notEqual(row.turnId, first);
          assert.equal(row.toolResult.details.delegations[0].originTurnId, first);
          assert.equal(row.toolResult.details.delegations[0].report, "remote-result-42");
          events.push("persisted");
          continuationRun = runtime
            .prompt({ text: params.content, backgroundCompletion: params.backgroundCompletion }, undefined, params.turnId)
            .then(async () => {
              await endTurn(host, params.turnId);
              activeTurns.delete(sessionId);
              bridge.endTurn(sessionId, params.turnId, "completed");
            });
          events.push("accepted");
          return { accepted: true, turnId: params.turnId };
        }
        default:
          throw new Error(method);
      }
    },
  };
  const bridge = createAgentHostBridge({
    getHost: () => host,
    channels: IPC.invoke,
    invoke: (channel, args) => handlers.get(channel)(...args),
    isSessionBusy: (id) => activeTurns.has(id),
    log: (...args) => errors.push(args),
  });
  coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar,
    getHost: () => host,
    start: (sessionId, origin) =>
      bridge.startBackgroundContinuation(sessionId, origin).catch((error) => {
        errors.push(error);
        throw error;
      }),
    isQuitting: () => false,
    log: (...args) => errors.push(args),
  });
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => sidecar,
    getAgentHostBridge: () => bridge,
    modeRuns: { definitionForPrompt: async () => undefined, prepareTurn: async () => undefined },
    logger: { app() {} },
    persistenceOutbox: {},
    dataDir: join(scratch, "data"),
    activeTurns,
    activeTurnUsages: new Map(),
    completionNoticeTurns: new Set(),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    recordTurnStart() {},
    isTurnDispatchable: (id, turn) => activeTurns.get(id) === turn,
    acquireSessionOperation: async () => () => {},
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "fixture",
      modelId: "fixture",
      sidecarParams: { remoteWorkspace, sessionId: owner.id, mode: "agent", provider: providerConfig },
    }),
    finishTurn: async (id, reason, code, options) => {
      await endTurn(host, options.turnId, reason);
      activeTurns.delete(id);
    },
    emitAgentEvent: (envelope) => {
      bridge.ingest(envelope);
    },
    setNotificationViewingSessionId() {},
  });
  bridge.requests.bind(sessionId, first);
  runtime = new DesktopAgentRuntime({
    host,
    sessionId,
    turnId: first,
    mode: "agent",
    remoteWorkspace,
    commandShell,
    provider: providerConfig,
    thinkingLevel: "off",
    subagentScheduler: scheduler,
    subagents: [{ name: "explorer", description: "Inspect", tools: ["Read"], prompt: "Inspect", source: "builtin" }],
    onEvent: (envelope) => {
      if (envelope.event.type === "error") errors.push(envelope.event);
    },
  });
  // If Task starts waiting synchronously for its worker, break the circular wait.
  const watchdog = setTimeout(() => {
    fixtureFailure = new Error("Parent did not yield while the worker was running");
    releaseWorker.resolve();
  }, 20_000);
  try {
    await runtime.prompt("Check remotely", "original", first);
  } finally {
    clearTimeout(watchdog);
  }
  if (fixtureFailure) throw fixtureFailure;
  assert.deepEqual(errors, []);
  assert.equal(round, 2);
  const [record] = scheduler.sessionDelegations(sessionId).values();
  assert.equal(record?.status, "running");
  await endTurn(host, first);
  await assert.rejects(
    bridge.startBackgroundContinuation(sessionId, { host, id: "remote-bash", sourceTurnId: first }),
    /Background continuation is no longer allowed/,
  );
  releaseWorker.resolve();
  // claimDeliveries already sets reportDelivered. Wait for the ACK RPC itself.
  const deadline = Date.now() + 10000;
  while (!events.includes("ack") && !errors.length && Date.now() < deadline) await delay(20);
  await continuationRun;
  if (fixtureFailure) throw fixtureFailure;
  assert.deepEqual(errors, []);
  assert.deepEqual(events, ["persisted", "accepted", "ack"]);
  assert.equal(scheduler.outstandingDeliveryCount(sessionId), 0);
  assert.equal((await reportRows()).length, 1);
  assert.equal((await read()).messages.filter((m) => m.role === "user").length, 1);
  assert.equal(activeTurns.size, 0);
  assert.equal(round, 3);
  assert.equal(workers, 1);
  console.log(
    "PASS remote workspace Task after parent turn end, TaskReport persisted, accepted and ACKed once, no synthetic user, Bash denied",
  );
} finally {
  releaseWorker.resolve();
  coordinator?.dispose();
  await runtime?.dispose();
  await host.stop();
  await new Promise((resolve) => provider.close(resolve));
  await rm(scratch, { recursive: true, force: true });
}
