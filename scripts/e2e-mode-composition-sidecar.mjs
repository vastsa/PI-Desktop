#!/usr/bin/env node
/** Offline composition E2E: catalog -> Main -> Host claim -> real sidecar -> durable settlement. */
import assert from "node:assert/strict";
import { parse, stringify } from "yaml";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { register } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as nextTimer } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, createSession } from "./e2e/session.mjs";
import { compositionScenarios, workflowRequest } from "./e2e/fixtures/mode-composition-scenarios.mjs";
import { AgentSidecar } from "../packages/host-runtime/dist/agent-sidecar.js";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";
import { InflightCheckpointer } from "../packages/host-runtime/dist/inflight-checkpoint.js";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createAgentHostBridge } = await import("../apps/desktop/electron/main/agent-host-bridge.ts");
const { PersistenceOutbox } = await import("../apps/desktop/electron/main/persistence-outbox.ts");
const { createEventPersistence } = await import("../apps/desktop/electron/main/runtime/event-persistence.ts");
const { createModeCatalogService } = await import("../apps/desktop/electron/main/runtime/mode-catalog.ts");
const { createModeRunCoordinator } = await import("../apps/desktop/electron/main/runtime/mode-runs.ts");
const { toSidecarModeDefinition } = await import("../apps/desktop/electron/main/runtime/mode-sidecar-definition.ts");
const { createPlanRuntime } = await import("../apps/desktop/electron/main/runtime/plans.ts");
const { createSessionCoordination } = await import("../apps/desktop/electron/main/runtime/session-coordination.ts");
const { modeCompositionRecipe } = await import("./e2e/fixtures/mode-composition-recipes.mjs");
const { IPC, substituteModeVariables } = await import("@pi-desktop/shared");

assert.ok(process.env.PI_SCRATCH_DIR, "PI_SCRATCH_DIR must point to an existing scratch directory");
assert.ok(process.env.PI_DESKTOP_HOST_BIN, "PI_DESKTOP_HOST_BIN must point to the candidate Host binary");
const binary = resolveHostBinary();
const configuredBinary = resolve(process.env.PI_DESKTOP_HOST_BIN);
assert.ok(binary === configuredBinary || (process.platform === "win32" && binary === configuredBinary + ".exe"),
  "Do not fall back to a different Host binary");
const entry = resolve(process.env.PI_DESKTOP_SIDECAR_ENTRY ??
  fileURLToPath(new URL("../packages/agent-runtime/dist-bundle/sidecar.js", import.meta.url)));
await access(entry);

const modelId = "mode-composition-fixture";
const root = await mkdtemp(join(resolve(process.env.PI_SCRATCH_DIR), "mode-composition-sidecar-"));
const workspace = join(root, "workspace");
const dataDir = join(root, "data");
const home = join(root, "home");
const env = {
  PI_SCRATCH_DIR: root, PI_DESKTOP_DATA_DIR: dataDir,
  PI_DESKTOP_AGENTS_DIR: join(root, "agents"), PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
  HOME: home, USERPROFILE: home, APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "localappdata"),
  XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
  TMPDIR: root, TMP: root, TEMP: root,
};

async function withDeadline(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(fixtureError ?? new Error(label + ": " + errors.join("; "))), 30_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

const builtins = process.argv.includes("--builtin");
const ignoredOverride = "Do not load this legacy builtin override.";
const errors = [];
let fixtureError;
let active;
let requests = 0;
const server = createServer(async (request, response) => {
  try {
    const current = active;
    assert.ok(current, "unexpected model request outside a claimed turn");
    assert.equal(++current.requests, 1, "exactly one model request per claimed turn");
    requests += 1;
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/chat/completions");
    request.setEncoding("utf8");
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, modelId);
    const instructions = body.messages.filter(({ role }) => role === "system" || role === "developer")
      .flatMap(({ content }) => typeof content === "string" ? [content] : content.map((part) => part.text)).join("\n");
    assert.ok(instructions.includes(current.prompt), "the selected stage instructions reached the model");
    if (builtins) {
      for (const [marker, expected] of [
        ["You are in Agent mode.", current.recipe === "agent"],
        ["You are drafting a plan.", current.recipe === "plan" && current.stage === "draft"],
        ["You are implementing an approved plan.", current.recipe === "plan" && current.stage === "implement"],
        ["You are in Goal mode.", current.recipe === "goal"],
        ["Identify the deliverables", current.recipe === "goal" && current.firstTurn],
        ["Review the handoff for completed work", current.recipe === "goal" && Boolean(current.inputs.history?.length)],
        ["This is the last round in the turn budget.", current.recipe === "goal" && current.lastTurn],
      ]) assert.equal(instructions.includes(marker), expected, marker);
      assert.equal(instructions.includes(ignoredOverride), false);
    }
    if (current.inputs.revisionContext) {
      assert.match(instructions, /rejected the submitted revision/);
      assert.doesNotMatch(instructions, /approved the previous stage/);
    }
    assert.equal(instructions.includes("Legacy first-turn marker."), current.legacyGoal && current.firstTurn);
    assert.equal(instructions.includes("Legacy unconditional marker."), current.legacyGoal);
    const data = instructions.match(/<workflow-inputs>\s*([\s\S]*?)\s*<\/workflow-inputs>/);
    assert.ok(data, "workflow data was separate from the user prompt");
    assert.deepEqual(JSON.parse(data[1]), current.inputs, "the model sees exactly the data granted to this claim");
    const tools = body.tools.map((tool) => tool.function?.name);
    const scripted = current.recipe === "ptc" || (!builtins && current.recipe === "delivery" && current.stage === "implement");
    assert.equal(tools.includes("codemode"), scripted, "script exposure follows the frozen stage");
    assert.equal(tools.includes("Read"), !scripted, "scripted tasks have no direct Read");
    assert.equal(tools.includes("Write"), !current.inspect && !scripted, "Write requires direct work");
    if (current.completion) assert.ok(tools.includes("CompleteStage"));

    const toolCalls = current.completion ? [{ index: 0, id: current.turnId, type: "function", function: {
      name: "CompleteStage", arguments: JSON.stringify(current.completion),
    } }] : undefined;
    const delta = { role: "assistant", content: current.reply, tool_calls: toolCalls };
    const chunk = { id: current.turnId, object: "chat.completion.chunk", created: 1, model: modelId,
      choices: [{ index: 0, delta, finish_reason: toolCalls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  } catch (error) {
    fixtureError ??= error;
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Offline model fixture rejected the request" } }));
  }
});

let host;
let sidecar;
let inflightCheckpointer;
try {
  await Promise.all([workspace, dataDir, home, env.PI_DESKTOP_AGENTS_DIR].map((dir) => mkdir(dir, { recursive: true })));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1";
  host = new HostProcess({ binaryPath: binary, dataDir, env, onStderr() {} });
  await host.handshake();
  await host.call("workspace.set", { path: workspace });
  host.onNotification((method, params) => {
    if (method !== "permissions.request") return;
    errors.push("Unexpected permission request: " + params.toolName);
    void host.call("permissions.resolve", { requestId: params.requestId, decision: "deny" })
      .catch((error) => errors.push(String(error)));
  });

  const log = (level, message, data) => {
    if (level === "warn" || level === "error") errors.push(message + ": " + JSON.stringify(data));
  };
  const logger = { app: (_area, ...args) => log(...args) };
  const catalog = createModeCatalogService({ dir: join(root, "modes"), composedBuiltins: builtins });
  const calls = { "modes.start": [], "modes.startGoal": [], "modes.claimTurn": [], "modes.completeStage": [], "session.endTurn": [], "modes.settleTurn": [] };
  const port = {
    async call(method, params, timeout) {
      const result = await host.call(method, params, timeout);
      if (Object.hasOwn(calls, method)) calls[method].push({ params, result });
      return result;
    },
    isAvailable: () => host.isAvailable(),
    onNotification: (handler) => host.onNotification(handler),
    onExit: (handler) => host.onExit(handler),
  };
  const activeTurns = new Map();
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => port, isSessionBusy: coordination.isSessionBusy,
    invoke: async () => { throw new Error("Unexpected Agent Host invocation"); }, log });
  const dispatches = [];
  let dispatchReady;
  const runs = createModeRunCoordinator({ getHost: () => port, catalog, logger, isQuitting: () => false,
    startContinuation: async (sessionId, origin, content) => {
      dispatches.push({ sessionId, origin, content });
      dispatchReady?.resolve();
    }, abortTurn: async () => {}, notifyTurn: async () => {},
  });
  const state = {
    runtimeState: { host: port, agentHostBridge: bridge }, logger, activeTurns, activeToolCalls: new Map(),
    planSubmissionTurnIds: new Set(), approvedExecutionIdsBySession: new Map(), approvedExecutionTurns: new Map(),
    pendingExecutionFinishes: new Map(), emitAgentEvent() {},
  };
  const plans = createPlanRuntime({
    ...state, planState: { approvedExecutionDrain: null }, sendToRenderer() {}, coordination, scheduledRunsBySession: new Map(),
    claimedExecutionSessions: new Map(), startedApprovedExecutions: new Set(), finishedApprovedExecutions: new Set(),
    dispatchingApprovedExecutions: new Set(), inFlightExecutionFinishes: new Set(), announceTurnEnded() {},
    acquireSessionOperation: coordination.acquireSessionOperation, isQuitting: () => false,
    onTurnEnded: (...args) => runs.settleTurn(...args),
  });
  const outbox = new PersistenceOutbox(dataDir, log);
  inflightCheckpointer = new InflightCheckpointer((checkpoint) => host.call("session.saveInflightMessage", checkpoint));
  const persistence = createEventPersistence({
    ...state, steeringReplies: new Set(), completionNoticeTurns: new Set(),
    activeToolCallKey: (session, call) => session + ":" + call, planSubmissionTurnKey: coordination.planSubmissionTurnKey,
    inflightCheckpointer, persistenceOutbox: outbox, addActiveTurnUsage: coordination.addActiveTurnUsage,
    isStaleTerminalEvent: coordination.isStaleTerminalEvent, transcriptRewrite: coordination,
    finishApprovedExecution: plans.finishApprovedExecution, finishTurn: plans.finishTurn,
  });

  // Do not inherit proxy configuration, provider credentials, or an application profile into the Runtime.
  const osEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => ["path", "systemroot", "windir", "comspec", "pathext"].includes(key.toLowerCase())));
  sidecar = new AgentSidecar({ launch: { command: process.execPath, args: [entry], cwd: workspace, env: { ...osEnv, ...env } }, onStderr() {} });
  sidecar.setHost(port);
  sidecar.onNotification((method, envelope) => {
    if (method !== "agent.event") return;
    const current = active;
    if (!current || envelope.sessionId !== current.sessionId || envelope.turnId !== current.turnId) return;
    try {
      bridge.ingest(envelope);
      persistence.persistAgentEvent(envelope);
      const event = envelope.event;
      if (event.type === "message_end" && event.message.role === "assistant" && event.message.content?.trim()) {
        current.replies.push(event.message.content);
      }
      if (event.type === "agent_end") current.ended.resolve(event);
      if (event.type === "error") current.ended.reject(fixtureError ?? new Error(event.error.code + ": " + event.error.message));
    } catch (error) {
      current.ended.reject(error);
    }
  });
  await sidecar.call("sidecar.configure", { networkProxy: { mode: "direct" } });
  const commandShell = (await host.call("commandShells.list")).effective;
  const provider = { id: "fixture", name: "Offline fixture", vendorKey: "custom", baseUrl, modelId, apiKey: "fixture-only",
    apiStyle: "chat_completions", supportsReasoning: false, supportedThinkingLevels: ["off"],
    modelConfig: { source: "generic", name: "Fixture", baseUrl, reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 },
  };

  async function exercise(recipe) {
    const id = builtins ? recipe : "offline-" + recipe;
    if (!builtins) {
      const bundle = modeCompositionRecipe(recipe, id);
      if (recipe === "delivery") {
        const mixed = parse(bundle.source);
        mixed.stages.draft.execution = "direct";
        mixed.stages.implement.execution = "ptc";
        bundle.source = stringify(mixed);
      }
      if (recipe === "goal") {
        const legacy = parse(bundle.source);
        legacy.stages.work.guidance = [{ when: "firstTurn", text: "Legacy first-turn marker." }, "local-guide"];
        legacy.prompts["local-guide"] = "Legacy unconditional marker.";
        bundle.source = stringify(legacy);
      }
      const saved = await catalog.writeBundle(id, bundle);
      assert.equal(saved.modes.find((mode) => mode.id === id)?.available, true, JSON.stringify(saved.diagnostics));
    }
    if (builtins) {
      const bundle = await catalog.readBundle(id);
      const authored = parse(bundle.source);
      const references = Object.fromEntries(Object.entries(authored.stages).map(([stage, step]) => [stage, step.prompt]));
      const legacy = stringify({ prompts: { ...authored.prompts, [id + "-1"]: ignoredOverride }, references });
      const overrides = join(root, "modes", ".builtin-prompts");
      await mkdir(overrides, { recursive: true });
      await writeFile(join(overrides, id + ".yaml"), legacy);
      await assert.rejects(catalog.writeBundle(id, bundle), { errorCode: "MODE_DEFINITION_INVALID" });
      await catalog.refresh();
    }
    const snapshot = await catalog.definition(id);
    assert.equal(snapshot?.version, 2);
    assert.equal(snapshot.source, builtins ? "builtin" : "user");
    const { id: sessionId } = await createSession(host, workspace, id);
    if (!builtins || id !== "agent") {
      await host.call("session.configure", { id: sessionId, mode: id, permissionMode: "auto",
        ...(!builtins || id === "goal" ? { modeSnapshot: snapshot } : {}) });
    }
    const goalInputReset = builtins && id === "goal";
    let runId;
    const turns = new Set();
    const replies = [];
    await compositionScenarios[recipe === "ptc" ? "agent" : recipe]({
      async review(run, artifactRevision) {
        return (await runs.reviewArtifact({ sessionId, runId: run.id, artifactRevision })).artifact;
      },
      decide(run, action, artifactRevision, feedback) {
        return runs.resolve({ sessionId, runId: run.id, expectedRevision: run.revision, action, artifactRevision, feedback });
      },
      async turn(spec) {
        const origin = spec.origin ?? "user";
        let content = workflowRequest;
        if (origin !== "user") {
          if (!dispatches.length) {
            dispatchReady = Promise.withResolvers();
            try { await withDeadline(dispatchReady.promise, id + " continuation not dispatched"); }
            finally { dispatchReady = undefined; }
          }
          const dispatch = dispatches.shift();
          assert.deepEqual([dispatch.sessionId, dispatch.origin], [sessionId, origin]);
          content = dispatch.content;
        }
        const turnId = await beginTurn(host, sessionId);
        assert.ok(!turns.has(turnId), "continuation claims a fresh turn");
        turns.add(turnId);
        activeTurns.set(sessionId, turnId);
        coordination.recordTurnStart(sessionId, turnId);
        const continuationInput = goalInputReset && origin !== "user" ? "agent" : id;
        const prepared = await runs.prepareTurn({ sessionId, turnId, sessionMode: continuationInput, origin, content });
        const claimMethod = origin === "user" && !runId ? (goalInputReset ? "modes.startGoal" : "modes.start") : "modes.claimTurn";
        const claim = calls[claimMethod].find((call) => call.params.turnId === turnId)?.result;
        assert.ok(claim?.claimed);
        runId ??= claim.run.id;
        assert.equal(claim.run.id, runId, "a continuation cannot replace the run");
        assert.equal(prepared.definition, claim.definition, "Sidecar uses the frozen Host definition");
        assert.deepEqual([prepared.modeTurn.runId, prepared.modeTurn.stageId], [runId, spec.stage]);
        if (goalInputReset && origin === "user") await runs.resetGoalInput(sessionId);
        assert.deepEqual(prepared.modeTurn.workflowInputs, spec.inputs);
        if (spec.inspect) {
          const path = "inspect-denied.txt";
          await assert.rejects(host.call("tools.execute", { sessionId, turnId, toolCallId: "inspect-write", toolName: "Write",
            mode: "agent", args: { path, content: "fixture" } }), { errorCode: "MODE_INSPECT_READ_ONLY" });
          await assert.rejects(access(join(workspace, path)), { code: "ENOENT" });
        }
        const tested = { ...spec, sessionId, turnId, firstTurn: turns.size === 1, lastTurn: turns.size === claim.run.maxTurns,
          legacyGoal: !builtins && recipe === "goal",
          recipe, requests: 0, replies: [], ended: Promise.withResolvers(),
          prompt: substituteModeVariables(snapshot.stages.find(({ id }) => id === spec.stage).prompt, {
            runId, runInput: spec.inputs.objective ?? spec.inputs.request, artifactPaths: claim.run.artifactPaths,
          }).trim() };
        active = tested;
        const [accepted, terminal] = await withDeadline(Promise.all([sidecar.call("agent.prompt", {
          sessionId, turnId, content, mode: id, modeDefinition: toSidecarModeDefinition(prepared.definition), modeTurn: prepared.modeTurn,
          workspaceRoot: workspace, projectPath: workspace, projectInstructions: { entries: [] }, scratchDir: root,
          commandShell, thinkingLevel: "off", trustedExtensions: [], pluginTools: [], pluginSkills: [], subagents: [],
          compactionSettings: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 }, provider,
        }), tested.ended.promise]), id + "/" + spec.stage + " turn timed out");
        await persistence.flush();
        if (fixtureError) throw fixtureError;
        assert.deepEqual([accepted.accepted, accepted.turnId], [true, turnId]);
        assert.equal(tested.requests, 1);
        const completions = calls["modes.completeStage"].filter(({ params }) => params.turnId === turnId);
        assert.deepEqual(completions.map(({ params, result }) => [params.sessionId, params.runId, params.summary, result.status]),
          spec.completion ? [[sessionId, runId, spec.completion.summary, spec.outcome]] : []);
        const expectedReply = spec.reply ?? (spec.acceptSummary || spec.outcome === "awaiting_approval" ? spec.completion.summary : undefined);
        assert.deepEqual(tested.replies, expectedReply ? [expectedReply] : [], "never duplicate or invent a visible reply");
        replies.push(...tested.replies);
        assert.equal(terminal.workflowHandoff, spec.handoff);
        const ends = calls["session.endTurn"].filter(({ params }) => params.turnId === turnId);
        assert.deepEqual(ends.map(({ params }) => params.status), ["completed"]);
        const settlements = calls["modes.settleTurn"].filter(({ params }) => params.turnId === turnId);
        assert.deepEqual(settlements.map(({ params }) => [params.runId, params.outcome, params.handoff]), [[runId, "completed", spec.handoff]]);
        const [{ result }] = settlements;
        assert.equal(result.run.activeTurnId, undefined);
        if (goalInputReset && turns.size === 1) {
          // Exercise lastTurn on a real claim without changing the builtin recipe.
          await runs.update({ sessionId, runId, expectedRevision: result.run.revision, budget: { maxTurns: 3, maxTokens: null } });
        }
        active = undefined;
        return result;
      },
    }, builtins);
    await outbox.flush(() => port);
    assert.equal(outbox.size(), 0);
    const { session } = await host.call("session.get", { id: sessionId });
    assert.deepEqual(session.messages.filter(({ role, content }) => role === "assistant" && content?.trim()).map(({ content }) => content), replies);
    // Give Main's zero-delay scheduler a checkpoint; no new turn should be pending.
    await nextTimer(0);
    assert.deepEqual(dispatches, []);
    assert.deepEqual(errors, []);
    console.log("PASS " + recipe + ": " + turns.size + " real sidecar turns; Host settlement and saved transcript verified");
  }

  const recipes = builtins ? ["agent", "ptc", "plan", "goal"] : Object.keys(compositionScenarios);
  for (const recipe of recipes) await exercise(recipe);
  if (fixtureError) throw fixtureError;
  console.log("PASS " + recipes.length + (builtins ? " builtin" : " composed") + " workflows, " + requests + " loopback model requests");
} finally {
  try {
    await sidecar?.dispose();
  } finally {
    try {
      await inflightCheckpointer?.flushAll();
      inflightCheckpointer?.dispose();
      await host?.dispose();
    } finally {
      if (server.listening) {
        const closed = new Promise((done) => server.close(done));
        server.closeAllConnections();
        await closed;
      }
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }
}
