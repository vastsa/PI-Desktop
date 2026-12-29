// Deterministic provider, production runtime + Main admission/coordinator, real Host/process.
// No provider credentials or production profile.
import assert from "node:assert/strict";
import { register } from "node:module";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createBackgroundContinuationCoordinator } = await import("../apps/desktop/electron/main/runtime/background-continuations.ts");
const { createAgentHostBridge } = await import("../apps/desktop/electron/main/agent-host-bridge.ts");
const { registerAgentIpc } = await import("../apps/desktop/electron/main/ipc/agent-ipc.ts");
const { handleMarkdownFileLinkClick } = await import("../apps/desktop/src/lib/chat-links.ts");
const { resolveExternalChatRef } = await import("../apps/desktop/electron/main/chat-ref-resolve.ts");
const { IPC } = await import("../packages/shared/dist/index.js");
const { DesktopAgentRuntime } = await import("../packages/agent-runtime/dist/runtime.js");
const { Host, resolveHostBinary } = await import("./e2e/host.mjs");
const { createSession, configureSession, beginTurn, endTurn } = await import("./e2e/session.mjs");
const root = fileURLToPath(new URL("..", import.meta.url));
const finite = process.argv.includes("--finite");
const artifacts = join(root, ".cache", "background-continuation");
await mkdir(artifacts, { recursive: true });
const scratch = await mkdtemp(join(artifacts, "run-")), workspace = join(scratch, "workspace");
await mkdir(workspace);
await writeFile(join(workspace, "report.cjs"), `
const fs = require("node:fs");
const report = require("node:path").join(process.env.PI_OUTPUT_DIR, "report.csv");
fs.writeFileSync(report, "exitCode,7");
if (fs.readFileSync(report, "utf8") !== "exitCode,7") throw new Error("Report verification failed");
console.log(report);
`);
await writeFile(join(workspace, "test.cjs"), `const fs=require('fs');const timer=setInterval(()=>{if(!fs.existsSync('release'))return;clearInterval(timer);process.stdout.write('final-stdout\\n');process.stderr.write('final-assertion-error\\n');process.exitCode=7;},50);`);
const host = new Host(resolveHostBinary(), join(scratch, "data"), { quiet: true, env: { PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter) } });
let round = 0, job, reportPath, fixtureFailure, resumed = false, settled = false, runtime, bridge, coordinator, wakeTimer;
const starts = [], errors = [], messages = [], handlers = new Map(), activeTurns = new Map();
const provider = createServer(async (req, res) => {
  try {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); const step = round++;
    let delta;
    if (step === 0) {
      assert(body.tools.some(tool => tool.function.name === "Bash" && !tool.function.parameters.properties.notifyOnExit));
      const args = finite ? { command: "node test.cjs" } : { command: "node test.cjs", runInBackground: true };
      delta = { role: "assistant", tool_calls: [{ index: 0, id: "launch-test", type: "function", function: { name: "Bash", arguments: JSON.stringify(args) } }] };
    } else if (step === 1 || (finite && step === 2)) {
      const result = JSON.parse(body.messages.find(message => message.role === "tool" && message.tool_call_id === "launch-test").content);
      assert.equal(result.delivery, finite ? "on_settle" : "on_failure");
      job = result.job;
      if (finite) {
        assert.match(body.messages.at(-1).content, /do not poll/i);
        delta = { role: "assistant", tool_calls: [{ index: 0, id: `poll-${step}`, type: "function", function: { name: "BashOutput", arguments: JSON.stringify({ id: job.id }) } }] };
      } else {
        delta = { role: "assistant", content: "The daemon is running; abnormal failure will be reported." };
      }
    } else if (step === (finite ? 3 : 2)) {
      assert.equal(settled, true, "first turn must really end before resume");
      const result = body.messages.find(message => message.role === "tool" && message.tool_call_id === `background-completion-${job.id}`);
      assert(result, "the same job result must enter context as tool data");
      assert.match(result.content, /final-assertion-error/); assert.match(result.content, /"exitCode":7/);
      assert.equal(body.messages.filter(message => message.role === "user").length, 1, "no invented user request");
      delta = { role: "assistant", tool_calls: [{ index: 0, id: "generate-report", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "node report.cjs" }) } }] };
    } else if (step === (finite ? 4 : 3)) {
      const report = JSON.parse(body.messages.find(message => message.tool_call_id === "generate-report").content);
      assert.equal(report.exitCode, 0);
      reportPath = report.stdout.trim();
      resumed = true;
      delta = { role: "assistant", content: `The original test failed with exit code 7. [Report](<${reportPath}>)` };
    } else if (step === (finite ? 5 : 4)) {
      assert(body.messages.some(message => message.role === "tool" && message.content.includes("research") && message.content.includes("review")));
      delta = { role: "assistant", tool_calls: [{ index: 0, id: "follow-up-report", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "node report.cjs" }) } }] };
    } else if (step === (finite ? 6 : 5)) {
      const report = JSON.parse(body.messages.find(message => message.tool_call_id === "follow-up-report").content);
      assert.equal(report.exitCode, 0);
      assert.equal(report.artifactError, undefined);
      delta = { role: "assistant", content: "The reviewed report is ready." };
    } else throw new Error("duplicate automatic turn");
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (value, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: `fixture-${step}`, object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: value, finish_reason }] })}\n\n`);
    chunk(delta); chunk({}, delta.tool_calls ? "tool_calls" : "stop"); res.end("data: [DONE]\n\n");
  } catch (error) { fixtureFailure = error; res.writeHead(400); res.end(String(error)); }
});
await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
let continuationRun;
try {
  await host.start();
  assert.notEqual((await host.call("settings.get")).backgroundJobContinuationEnabled, false, "background continuation defaults on");
  if (process.platform === "win32") {
    await host.call("settings.set", { defaultCommandShell: "cmd" });
  }
  const owner = await createSession(host, workspace, "Automatic continuation fixture");
  await configureSession(host, owner, "agent", "auto");
  const { effective: commandShell } = await host.call("commandShells.list");
  const providerConfig = { id: "fixture", name: "Local deterministic fixture", baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, modelId: "fixture", apiKey: "", authKind: "none", apiStyle: "chat_completions", supportsReasoning: false, supportedThinkingLevels: ["off"] };
  const sidecar = { setProjectInstructionRoot() {}, async call(method, params) {
    assert.equal(method, "agent.prompt"); starts.push(params.turnId);
    continuationRun = runtime.prompt({ text: params.content, backgroundCompletion: params.backgroundCompletion }, undefined, params.turnId).then(async () => {
      await endTurn(host, params.turnId); activeTurns.delete(owner.id);
      bridge.endTurn(owner.id, params.turnId, "completed");
    });
    return { accepted: true, turnId: params.turnId };
  } };
  bridge = createAgentHostBridge({ getHost: () => host, channels: IPC.invoke, invoke: (channel, args) => handlers.get(channel)(...args), isSessionBusy: id => activeTurns.has(id), log: (...args) => errors.push(args) });
  coordinator = createBackgroundContinuationCoordinator({ getHost: () => host, start: (sessionId, origin) => bridge.startBackgroundContinuation(sessionId, origin), isQuitting: () => false, log: (...args) => errors.push(args) });
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) }, getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => bridge,
    modeRuns: { definitionForPrompt: async () => undefined, prepareTurn: async () => undefined },
    logger: { app() {} }, persistenceOutbox: {}, dataDir: join(scratch, "data"), activeTurns, activeTurnUsages: new Map(), completionNoticeTurns: new Set(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    recordTurnStart() {}, isTurnDispatchable: (id, turn) => activeTurns.get(id) === turn, acquireSessionOperation: async () => () => {},
    resolveAgentRuntimeLaunch: async () => ({ workspaceRoot: workspace, providerId: "fixture", modelId: "fixture", sidecarParams: { sessionId: owner.id, mode: "agent", provider: providerConfig } }),
    finishTurn: async (id, reason, code, options) => { await endTurn(host, options.turnId, reason); activeTurns.delete(id); },
    emitAgentEvent: envelope => { messages.push(envelope.event); bridge.ingest(envelope); }, setNotificationViewingSessionId() {},
  });
  const first = await beginTurn(host, owner.id); activeTurns.set(owner.id, first);
  const prompt = finite ? "Run the test and check the final result." : "Start the daemon and handle any failure.";
  await host.call("session.appendMessage", { sessionId: owner.id, turnId: first,
    message: { id: "initial-user", role: "user", content: prompt, createdAt: new Date().toISOString() } });
  runtime = new DesktopAgentRuntime({ host, sessionId: owner.id, turnId: first, mode: "agent", projectPath: workspace, commandShell, provider: providerConfig, backgroundJobContinuationEnabled: true, thinkingLevel: "off", subagents: [], onEvent: envelope => { coordinator.observe(envelope); if (envelope.event.type === "error") errors.push(envelope.event); } });
  await runtime.prompt(prompt, "initial-user", first);
  if (fixtureFailure) throw fixtureFailure;
  assert.equal(round, finite ? 3 : 2, "the busy turn must end before requesting another snapshot");
  assert.equal((await host.call("backgroundJobs.wait", { sessionId: owner.id, id: job.id })).state, "running");
  const intent = await host.call("backgroundContinuations.list", {});
  assert.equal(intent.pending.some(item => item.sourceTurnId === first && item.id === job.id), finite);
  await endTurn(host, first); activeTurns.delete(owner.id); settled = true;
  await writeFile(join(workspace, "release"), "ready");
  // Same event-driven wake as wireHost; the harness exposes notifications as a log.
  let cursor = 0;
  wakeTimer = setInterval(() => {
    const next = host.notifications.slice(cursor); cursor = host.notifications.length;
    if (next.some(event => event.method === "backgroundTasks.changed")) coordinator.wake();
  }, 25);
  const deadline = Date.now() + 20_000;
  while (!resumed && !fixtureFailure && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  if (fixtureFailure) throw fixtureFailure;
  assert.equal(resumed, true, JSON.stringify(errors)); await continuationRun;
  coordinator.wake(); await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(starts.length, 1); assert.equal(round, finite ? 5 : 4); assert.deepEqual(errors, []);
  let clicked;
  assert(handleMarkdownFileLinkClick({ preventDefault() {} }, encodeURI(reportPath), workspace, undefined, path => { clicked = path; }));
  const { match } = await resolveExternalChatRef(clicked);
  assert.equal(match?.absolutePath, await realpath(reportPath));
  assert.equal(await readFile(match.absolutePath, "utf8"), "exitCode,7");
  const { items } = await host.call("sessionArtifacts.list", { sessionId: owner.id });
  assert.deepEqual(items.map(item => [item.turnId, item.path]), [["initial-user", "report.csv"]]);
  const selector = { sessionId: owner.id, versionId: items[0].versionId };
  assert.equal(await realpath((await host.call("sessionArtifacts.target", selector)).path), await realpath(reportPath));
  assert.equal((await host.call("sessionArtifacts.preview", selector)).base64, Buffer.from("exitCode,7").toString("base64"));
  const detail = await host.call("session.get", { id: owner.id });
  assert.equal(detail.session.messages.filter(message => message.role === "user").length, 1, "Main adds no synthetic user row");
  assert(detail.session.messages.some(message => message.role === "tool" && message.toolCallId === `background-completion-${job.id}`));
  assert.equal(detail.session.messages.find(message => message.toolCallId === `background-completion-${job.id}`).toolResult.details.sourceTurnId, first);
  const newer = await beginTurn(host, owner.id);
  await host.call("session.appendMessage", { sessionId: owner.id, turnId: newer,
    message: { id: "newer", role: "user", content: "Another question", createdAt: new Date().toISOString() } });
  await endTurn(host, newer);
  bridge.requests.bind(owner.id, newer);
  const reports = ["research", "review"].map(delegationId => ({
    delegationId, originTurnId: starts[0], agentName: "worker", status: "completed", turns: 1,
    toolCalls: 0, durationMs: 1, reportKind: "final", report: "done",
  }));
  await bridge.startBackgroundContinuation(owner.id, {
    kind: "subagent", host, deliveries: reports, id: reports[0].delegationId, ids: reports.map(item => item.delegationId),
  });
  await continuationRun;
  if (fixtureFailure) throw fixtureFailure;
  const delayed = await host.call("sessionArtifacts.list", { sessionId: owner.id });
  assert.deepEqual(delayed.items.map(item => item.turnId), ["initial-user", "initial-user"]);
  assert.deepEqual((await host.call("sessionArtifacts.list", { sessionId: owner.id, recentTurns: 1 })).items, []);
  // Actual settings writes revoke pending intent without touching its process.
  await writeFile(join(workspace, "waiting.cjs"), "setInterval(() => {}, 1000)");
  const source = await beginTurn(host, owner.id);
  const execute = (call, command) => host.call("tools.execute", {
    sessionId: owner.id, turnId: source, toolCallId: call, toolName: "Bash", mode: "agent", runInBackground: true,
    expectedCommandShellId: commandShell.id, expectedCommandShellDialect: commandShell.dialect,
    args: { command, runInBackground: true },
  });
  const launched = await execute("cancel-on-disable", "node waiting.cjs");
  assert.equal(launched.ok, true);
  const pendingJob = launched.content.job;
  await host.call("settings.set", { backgroundJobContinuationEnabled: false });
  const tasks = (await host.call("backgroundTasks.list")).tasks;
  assert.equal(tasks.find(task => task.id === pendingJob.id).continuation, "cancelled");
  const revoked = await host.call("backgroundJobs.output", { sessionId: owner.id, id: pendingJob.id });
  assert.equal(revoked.state, "running");
  assert.equal(revoked.delivery, "none");
  const disabledLaunch = await execute("disabled-registration", "node waiting.cjs");
  assert.equal(disabledLaunch.ok, true);
  assert.equal(disabledLaunch.content.continuationRequested, false);
  assert.equal(disabledLaunch.content.delivery, "none");
  await host.call("backgroundJobs.stop", { sessionId: owner.id, id: pendingJob.id, timeoutMs: 1000 });
  await host.call("backgroundJobs.stop", { sessionId: owner.id, id: disabledLaunch.content.job.id, timeoutMs: 1000 });
  await endTurn(host, source);
  assert.deepEqual((await host.call("backgroundContinuations.list", {})).tasks, []);
  clearInterval(wakeTimer);
  coordinator.dispose();
  await host.restart();
  assert.equal(await readFile(reportPath, "utf8"), "exitCode,7");
  assert.equal((await host.call("sessionArtifacts.preview", selector)).base64, Buffer.from("exitCode,7").toString("base64"));
  await host.call("session.truncateFrom", { sessionId: owner.id, fromMessageId: "initial-user" });
  assert.equal((await host.call("sessionArtifacts.target", selector)).unavailable, "notFound");
  assert.equal((await resolveExternalChatRef(clicked)).match, null);
  await assert.rejects(readFile(reportPath), { code: "ENOENT" });
  console.log(JSON.stringify({ ok: true, rounds: round, continuationTurns: starts.length, checks: ["original turn ended before process exit", "same job and final error output", "Main identity + AgentHost admission", "tool result rather than user instruction", "Bash and batched TaskReport deliveries", "restart and pruning", "default on", "disable revokes without killing process", "disabled launch omits continuation"] }, null, 2));
} finally {
  clearInterval(wakeTimer); coordinator?.dispose(); await runtime?.dispose(); await host.stop(); await new Promise(resolve => provider.close(resolve));
}
