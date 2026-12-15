#!/usr/bin/env node
/** Exercise the composed workflows in an isolated Desktop with a loopback provider. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { APP_VERSION, PROTOCOL_VERSION, modeRecipeSource, parseComposedModeDefinition } from "@pi-desktop/shared";
import { parse, stringify } from "yaml";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";

const scratch = realpathSync(process.env.PI_SCRATCH_DIR);
const testRoot = mkdtempSync(join(scratch, "plan-queue-e2e-"));
const dataDir = join(testRoot, "Host");
const hostBinary = realpathSync(process.env.PI_DESKTOP_HOST_BIN);
const desktopBinary = realpathSync(process.env.PI_DESKTOP_ELECTRON_BIN);
const desktopEntry = fileURLToPath(new URL("../apps/desktop", import.meta.url));
const osEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  ["path", "systemroot", "windir", "comspec", "pathext", "systemdrive", "username", "display", "xauthority", "chrome_devel_sandbox"].includes(key.toLowerCase())));
const paths = { HOME: testRoot, USERPROFILE: testRoot, APPDATA: join(testRoot, "Roaming"),
  LOCALAPPDATA: join(testRoot, "Local"), TEMP: join(testRoot, "Temp"), PI_DESKTOP_AGENTS_DIR: join(testRoot, "Agents"),
  PI_CODING_AGENT_DIR: join(testRoot, "CodingAgent") };
const work = join(testRoot, "workspace");
for (const dir of [...Object.values(paths), work, dataDir]) mkdirSync(dir, { recursive: true });
const env = { ...osEnv, ...paths, TMP: paths.TEMP, TMPDIR: paths.TEMP,
  PI_DESKTOP_DATA_DIR: dataDir, PI_DESKTOP_HOST_BIN: hostBinary };
const customSource = modeRecipeSource("plan", { id: "aaa", label: "Aaa" });
const manualSource = modeRecipeSource("plan", { id: "aaa-manual", label: "Aaa manual" })
  .replace("onPass: {stage: implement, approval: none}", "onPass: {stage: implement, approval: manual}");
const terminalRecipe = parse(modeRecipeSource("plan", { id: "aaa-terminal", label: "Aaa terminal" }));
terminalRecipe.stages.draft.next.onPass = "finish";
delete terminalRecipe.stages.implement;
const terminalSource = stringify(terminalRecipe);
const queuedScenarios = ["agent", "approve", "reject", "custom-approve", "custom-reject", "manual", "terminal"];
const immediateScenarios = ["append-same-agent", "append-same-agent-row", "append-goal", "append-agent", "append-agent-row"];
const stopScenarios = ["stop-after-approve", "stop-after-reject", "custom-stop-after-approve", "custom-stop-after-reject"];
const goalStopScenarios = ["goal-pause-remove", "goal-explicit-stop"];
const switchScenarios = ["locked-plan-send", "locked-deferred-plan"];
const scenarios = [...queuedScenarios, ...immediateScenarios, ...stopScenarios, ...goalStopScenarios, ...switchScenarios,
  "late-start", "enter", "disabled", "revoked"];
const records = [];
let failure;
let flow;
const server = createServer(async (req, res) => {
  try {
    assert.deepEqual([req.method, req.url], ["POST", "/v1/chat/completions"]);
    let json = "";
    for await (const chunk of req) json += chunk;
    const body = JSON.parse(json);
    const system = body.messages.filter(({ role }) => ["developer", "system"].includes(role)).map(({ content }) =>
      typeof content === "string" ? content : content.map(({ text }) => text).join(" ")).join("\n");
    const stage = system.includes("Answer the queued user message from the conversation without tools.") ? "interlude"
      : system.includes("You are implementing an approved plan.") ? "implement"
      : system.includes("You are drafting a plan.") ? "draft" : "agent";
    const tools = (body.tools ?? []).map(({ function: tool }) => tool.name);
    const lastUser = body.messages.findLast(({ role }) => role === "user");
    const user = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content);
    const count = records.length - flow.start;
    assert.equal(stage, flow.order[count], `${flow.name}: unexpected request ${count + 1}`);
    let text = `${flow.name}: ${stage} reply`;
    if (flow.name === "agent" && count === 0) text = "Agent initial reply";
    let toolCalls;
    if (flow.name === "enter" && count === 0) {
      assert.ok(tools.includes("EnterPlanMode"));
      const writes = ["before-entry.txt", "after-entry.txt"].map((path) => ({ name: "Write", arguments: JSON.stringify({ path, content: "must not be written" }) }));
      text = undefined;
      toolCalls = [writes[0], { name: "EnterPlanMode", arguments: JSON.stringify({ objective: "Draft the handoff objective" }) }, writes[1]]
        .map((call, index) => ({ index, id: "entry-" + index, type: "function", function: call }));
    } else if (flow.name === "revoked" && count === 0) {
      assert.ok(tools.includes("EnterPlanMode"));
      text = undefined;
      toolCalls = [{ index: 0, id: "revoked-entry", type: "function", function: {
        name: "EnterPlanMode", arguments: JSON.stringify({ objective: "Must not take over" }),
      } }];
    } else if (flow.name === "disabled" || flow.name === "revoked") {
      assert.ok(!tools.includes("EnterPlanMode"));
    } else if (stage === "draft") {
      assert.ok(tools.includes("CompleteStage"));
      assert.ok(!tools.includes("Write"));
      const revision = flow.name.endsWith("reject") && count > 0 ? 2 : 1;
      if (revision === 2) assert.match(system, /Revision fixture feedback/);
      if (flow.name === "enter") {
        assert.match(system, /Draft the handoff objective/);
        assert.ok(!tools.includes("SubmitPlan"));
      }
      text = undefined;
      toolCalls = [{ index: 0, id: `submit-${records.length}`, type: "function", function: {
        name: "CompleteStage", arguments: JSON.stringify({ summary: `Draft ${revision}`, artifacts: { plan: `# Exact plan ${revision}\n\nReview the fixture.` } }),
      } }];
    } else if (stage === "implement") {
      assert.ok(tools.includes("Write"));
      assert.ok(system.includes(`Exact plan ${flow.approved}`), "Only the approved immutable revision authorizes work");
      if (flow.name === "enter") assert.match(system, /enter initial user request/);
    } else if (stage === "interlude") {
      assert.deepEqual(tools, [], "An independent reply cannot execute or submit a Plan");
      assert.ok(!system.includes("<workflow-inputs>"));
      assert.ok(user.includes(`${flow.name} queued message`));
    }
    records.push({ stage, user });
    if (count === 0 && flow.release) await flow.release.promise;
    if (count === 1 && flow.releaseReplacement) await flow.releaseReplacement.promise;
    if (stage === "interlude" && flow.releaseInterlude) await flow.releaseInterlude.promise;
    if (stage === "draft" && flow.releaseDraft) await flow.releaseDraft.promise;
    const response = { id: `fixture-${records.length}`, object: "chat.completion.chunk", created: 1, model: "fixture",
      choices: [{ index: 0, delta: { role: "assistant", content: text, tool_calls: toolCalls }, finish_reason: toolCalls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`);
  } catch (error) {
    failure ??= error;
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Invalid request for offline fixture" } }));
  }
});

let seed;
let child;
let socket;
let output = "";
let seq = 0;
let appExit;
async function until(label, attempt, ms = 25_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (failure) throw failure;
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw Error(`Desktop exited while waiting for ${label}: ${child.exitCode ?? child.signalCode}`);
    }
    const result = await attempt();
    if (result) return result;
    await delay(50);
  }
  throw Error(`Timed out: ${label}`);
}
async function evaluate(expression) {
  const id = ++seq;
  const reply = once(socket, "message", { signal: AbortSignal.timeout(18_000) });
  socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  const result = JSON.parse((await reply)[0].data);
  assert.equal(result.id, id);
  assert.ok(!result.error && !result.result.exceptionDetails, JSON.stringify(result));
  return result.result.result.value;
}
function raw(method, ...args) {
  return evaluate(`window.piDesktop.invoke(window.piDesktop.channels.invoke[${JSON.stringify(method)}], ...${JSON.stringify(args)})`);
}
async function ipc(method, ...args) {
  const result = await raw(method, ...args);
  assert.equal(result?.ok, true, `${method}: ${JSON.stringify(result)}`);
  return result.data;
}
const readRun = async (id) => (await ipc("modesRunGet", id)).run;
const readQueue = async (id) => (await ipc("agentQueueList", { sessionId: id })).entries;
const readSession = async (id) => (await ipc("sessionGet", id)).session;
function decide(sessionId, run, action, artifactRevision, feedback) {
  return ipc("modesRunResolve", { sessionId, runId: run.id, expectedRevision: run.revision, action, artifactRevision, feedback });
}
async function nextDecision(id, revision) {
  return until(`artifact decision ${revision}`, async () => {
    const run = await readRun(id);
    return !run?.activeTurnId && run?.workflowDecision?.kind === "approval" && run.workflowDecision.artifactRevision === revision && run;
  });
}

async function click(label, selector, names = []) {
  await until(label, () => evaluate(`(() => {
    const names = ${JSON.stringify(names)};
    const node = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(el => !el.disabled && el.getClientRects().length && (!names.length || names.includes(el.getAttribute('aria-label') ?? el.textContent.trim())));
    if (!node) return false;
    node.click();
    return true;
  })()`));
}

async function selectChat(id) {
  await evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(id)})`);
  await until("selected chat composer", () => evaluate('Boolean(document.querySelector(".composer-input"))'));
}

const composerStop = () => click("Composer Stop button", ".stop-btn");

try {
  console.log("Starting isolated Host and loopback provider");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  seed = new HostProcess({ binaryPath: hostBinary, dataDir, env, onStderr() {} });
  await seed.handshake();
  assert.equal(seed.isAvailable(), true);
  await seed.call("workspace.set", { path: work });
  const { provider } = await seed.call("providers.create", { name: "Offline fixture", vendorKey: "custom", type: "openai_compatible",
    protocol: "openai_compatible", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, authKind: "api_key_and_base_url",
    defaultModelId: "fixture", secretValue: "fixture-only", apiStyle: "chat_completions" });
  const sessions = {};
  const custom = parseComposedModeDefinition(parse(customSource), "", { source: "user" });
  const manual = parseComposedModeDefinition(parse(manualSource), "", { source: "user" });
  const terminal = parseComposedModeDefinition(parse(terminalSource), "", { source: "user" });
  assert.ok(custom.ok && manual.ok && terminal.ok);
  for (const name of scenarios) {
    const recipe = name === "manual" ? manual : name === "terminal" ? terminal : name.startsWith("custom-") ? custom : undefined;
    const agent = ["agent", "late-start", "enter", "disabled", "revoked", ...immediateScenarios, ...switchScenarios].includes(name);
    const mode = name.startsWith("goal-") ? "goal" : recipe?.definition.id ?? (agent ? "agent" : "plan");
    const { session } = await seed.call("session.create", { title: name, projectPath: work, providerId: provider.id, modelId: "fixture", mode: "agent" });
    sessions[name] = session.id;
    await seed.call("session.configure", { id: session.id, mode, permissionMode: "ask", thinkingLevel: "off",
      ...(recipe ? { modeSnapshot: recipe.definition } : {}) });
  }
  const { turnId } = await seed.call("session.beginTurn", { sessionId: sessions.manual });
  const { run: seeded } = await seed.call("modes.start", { sessionId: sessions.manual, turnId, input: "Manual plan" });
  const submission = await seed.call("modes.completeStage", { sessionId: sessions.manual, turnId, runId: seeded.id, input: seeded.input,
    summary: "Draft awaiting Start", artifacts: { plan: "# Exact plan 1\n\nReview the fixture." } });
  assert.equal(submission.status, "awaiting_approval");
  await seed.call("session.endTurn", { turnId, status: "completed", createNotification: false });
  await seed.call("modes.settleTurn", { sessionId: sessions.manual, runId: seeded.id, turnId, outcome: "completed" });
  await seed.dispose();
  seed = undefined;

  console.log("Starting isolated Desktop");
  child = spawn(desktopBinary, [desktopEntry, "--remote-debugging-port=0", "--disable-background-networking",
    "--user-data-dir=" + join(testRoot, "Browser")],
    { cwd: testRoot, windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"] });
  appExit = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", (error) => { failure ??= error; resolve(); });
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-4000); });
  const page = await until("Desktop renderer", async () => {
    const match = output.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[0-9a-z-]+)/i);
    if (!match) return undefined;
    const targets = await fetch("http://" + new URL(match[1]).host + "/json/list", { signal: AbortSignal.timeout(2000) }).then(r => r.json());
    return targets.find(p => p.type === "page" && p.url.includes("/out/renderer/index.html") && !new URL(p.url).searchParams.has("surface"));
  }, 45_000);
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, "open", { signal: AbortSignal.timeout(8000) });
  await until("Desktop Host ready", async () => {
    if (!(await evaluate("Boolean(window.piDesktop && window.__PI_DESKTOP__)"))) return false;
    const v = (await raw("appGetVersion"))?.data;
    if (!v?.hostVersion) return false;
    assert.deepEqual([v.version, v.hostVersion, v.hostProtocolVersion], [APP_VERSION, APP_VERSION, PROTOCOL_VERSION]);
    return true;
  }, 60_000);
  assert.equal((await ipc("updatesGetState")).mode, "disabled");
  await evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");
  await ipc("settingsSet", { ...(await ipc("settingsGet")), language: "en", autoGenerateTitle: false });

  await ipc("modesBundleWrite", { id: "aaa", source: customSource, prompt: "" });
  await ipc("modesBundleWrite", { id: "aaa-manual", source: manualSource, prompt: "" });
  await ipc("modesBundleWrite", { id: "aaa-terminal", source: terminalSource, prompt: "" });

  const enterSession = sessions.enter;
  flow = { name: "enter", start: records.length, approved: 1, order: ["agent", "draft", "implement"],
    release: Promise.withResolvers(), releaseDraft: Promise.withResolvers() };
  await ipc("agentPrompt", { sessionId: enterSession, content: "enter initial user request", messageId: "enter-request" });
  await until("live Agent request", () => records.length === flow.start + 1);
  const original = await readRun(enterSession);
  assert.equal(original.modeId, "agent");
  assert.ok(original.activeTurnId);
  flow.release.resolve();
  try {
    await until("Plan request in the same turn", () => records.length === flow.start + 2);
    const plan = await readRun(enterSession);
    assert.notEqual(plan.id, original.id);
    assert.deepEqual([plan.modeId, plan.stageId, plan.activeTurnId, plan.input],
      ["plan", "draft", original.activeTurnId, "Draft the handoff objective"]);
    assert.equal((await readSession(enterSession)).mode, "plan");
    assert.ok(!existsSync(join(work, "before-entry.txt")) && !existsSync(join(work, "after-entry.txt")));
  } finally { flow.releaseDraft.resolve(); }
  const entered = await nextDecision(enterSession, 1);
  assert.equal(entered.roundsCompleted, 1);
  const cancelled = await ipc("agentQueuePush", { sessionId: enterSession, content: "Cancel this queued message", userMessageId: "cancelled-plan-message" });
  assert.equal((await readQueue(enterSession)).length, 1);
  await ipc("sessionConfigure", enterSession, { mode: "agent" });
  await ipc("agentQueueRemove", { turnId: cancelled.id });
  assert.deepEqual(await readQueue(enterSession), []);
  assert.equal((await readSession(enterSession)).mode, "agent");
  assert.deepEqual((await readRun(enterSession)).workflowDecision, entered.workflowDecision);
  await decide(enterSession, entered, "approve", 1);
  await until("approved Plan implementation", async () => {
    return (await readSession(enterSession)).messages?.some(({ role, content }) => role === "assistant" && content === "enter: implement reply");
  });
  assert.equal((await readSession(enterSession)).messages.filter(({ role }) => role === "user").length, 1);
  assert.equal((await readSession(enterSession)).mode, "agent");
  console.log("PASS EnterPlanMode: same durable turn, read-only draft, sibling writes skipped, approval after cancelling queued input");

  await ipc("modesSetEnabled", "plan", false);
  try {
    flow = { name: "disabled", start: records.length, order: ["agent"] };
    await ipc("agentPrompt", { sessionId: sessions.disabled, content: "Plan disabled", messageId: "disabled-request" });
    await until("plain Agent reply with Plan disabled", async () => {
      return (await readSession(sessions.disabled)).messages?.some(({ role, content }) => role === "assistant" && content === "disabled: agent reply");
    });
    console.log("PASS disabled Plan: Agent replies without exposing EnterPlanMode");
  } finally { await ipc("modesSetEnabled", "plan", true); }

  flow = { name: "revoked", start: records.length, order: ["agent", "agent"], release: Promise.withResolvers() };
  await ipc("agentPrompt", { sessionId: sessions.revoked, content: "Revoke Plan while the model is generating", messageId: "revoked-request" });
  await until("Agent request before revocation", () => records.length === flow.start + 1);
  await ipc("modesSetEnabled", "plan", false);
  try {
    flow.release.resolve();
    await until("Agent reply after mid-turn revocation", async () => {
      return (await readSession(sessions.revoked)).messages?.some(({ role, content }) => role === "assistant" && content === "revoked: agent reply");
    });
    assert.equal((await readSession(sessions.revoked)).mode, "agent");
    assert.deepEqual(records.slice(flow.start).map(({ stage }) => stage), flow.order);
    console.log("PASS mid-turn revocation: stale entry denied and tool removed from the next model request");
  } finally { await ipc("modesSetEnabled", "plan", true); }

  for (const name of queuedScenarios) {
    const id = sessions[name];
    const queuedContent = name + " queued message";
    const rejected = name.endsWith("reject");
    const detached = ["approve", "custom-approve", "custom-reject", "manual", "terminal"].includes(name);
    const order = name === "agent" ? ["agent", "agent"] : name === "manual" ? ["interlude", "implement"]
      : name === "terminal" ? ["draft", "agent"]
      : rejected ? ["draft", "interlude", "draft", "implement"] : ["draft", "interlude", "implement"];
    flow = { name, start: records.length, approved: rejected ? 2 : 1, order };
    let initialTurnId;
    if (name !== "manual") {
      flow.release = Promise.withResolvers();
      await ipc("agentPrompt", { sessionId: id, content: `${name} initial user request`, messageId: `${name}-request` });
      await until("initial model request", () => records.length === flow.start + 1);
      initialTurnId = (await readRun(id)).activeTurnId;
    }
    try {
      const entry = await ipc("agentQueuePush", { sessionId: id, content: queuedContent, userMessageId: `${name}-queued` });
      assert.equal(entry.content, queuedContent);
      assert.deepEqual((await readQueue(id)).map(row => row.content), [queuedContent]);
    } finally { flow.release?.resolve(); }
    if (detached) {
      const pending = await nextDecision(id, 1);
      if (name === "approve") {
        const before = await readQueue(id);
        const held = await ipc("agentQueuePrioritize", { sessionId: id, expectedTurnId: initialTurnId,
          composerMode: "goal", turnId: before[0].id });
        assert.equal(held.immediate, "waiting");
        const queueIdentity = (rows) => rows.map(({ id, content, position, priority, startGoal, userMessageId }) =>
          ({ id, content, position, priority, startGoal, userMessageId }));
        assert.deepEqual(queueIdentity(await readQueue(id)), queueIdentity(before), "Send now must keep the row and its queue position");
        assert.deepEqual((await readRun(id)).workflowDecision, pending.workflowDecision);
        assert.equal(records.length, flow.start + 1);
        const direct = await ipc("agentSteer", { sessionId: id, expectedTurnId: initialTurnId, composerMode: "goal",
          content: "Keep in the normal queue", messageId: "held-direct" });
        assert.equal(direct.immediate, "waiting");
        assert.equal(direct.queued, true);
        assert.equal((await readQueue(id)).find(row => row.id === direct.turnId).priority, undefined);
        assert.equal(records.length, flow.start + 1);
        await ipc("agentQueueRemove", { turnId: direct.turnId });
        console.log("PASS still-open workflow: warning outcome, no new turn or promotion");
      }
      await ipc("sessionConfigure", id, { mode: "agent" });
      assert.equal((await readSession(id)).mode, "agent");
      assert.deepEqual((await readRun(id)).workflowDecision, pending.workflowDecision);
    }
    if (name === "terminal") {
      const pending = await nextDecision(id, 1);
      assert.deepEqual((await readQueue(id)).map(row => row.content), [queuedContent]);
      assert.equal((await decide(id, pending, "approve", 1)).run.state, "finished");
    } else if (name !== "agent") {
      const pending = await nextDecision(id, 1);
      assert.deepEqual((await readQueue(id)).map(row => row.content), [queuedContent]);
      assert.equal(records.length, flow.start + (name === "manual" ? 0 : 1));
      flow.releaseInterlude = Promise.withResolvers();
      const chosen = await decide(id, pending, rejected ? "reject" : "approve", 1, rejected ? "Revision fixture feedback" : undefined);
      if (name === "manual") {
        assert.equal(chosen.run.workflowDecision.kind, "start");
        const stale = await raw("modesRunResolve", { sessionId: id, runId: pending.id, expectedRevision: chosen.run.revision, action: "start", artifactRevision: 2 });
        assert.equal(stale.ok, false);
        assert.deepEqual((await readQueue(id)).map(row => row.content), [queuedContent]);
        assert.equal(records.length, flow.start);
        await decide(id, chosen.run, "start", 1);
      }
      try {
        const expected = flow.start + (name === "manual" ? 1 : 2);
        await until("independent queued reply", () => records.length === expected);
        const held = await readRun(id);
        assert.equal(held.id, pending.id);
        assert.deepEqual([held.stageId, held.activeTurnId, held.roundsCompleted, held.tokensUsed],
          [rejected ? "draft" : "implement", undefined, pending.roundsCompleted, pending.tokensUsed]);
      } finally { flow.releaseInterlude.resolve(); }
      if (rejected) {
        const revised = await nextDecision(id, 2);
        assert.equal(revised.id, pending.id);
        assert.equal(revised.roundsCompleted, pending.roundsCompleted + 1);
        await decide(id, revised, "approve", 2);
      }
    }
    await until(`${name} final reply`, async () => {
      const session = await readSession(id);
      return session?.messages?.some(({ role, content }) => role === "assistant" && content === `${name}: ${flow.order.at(-1)} reply`);
    });
    const { messages, mode } = await readSession(id);
    if (detached) assert.equal(mode, "agent", "resolving the frozen workflow must not change input mode");
    assert.equal(messages.filter(({ role, content }) => role === "user" && content === queuedContent).length, 1);
    assert.deepEqual(await readQueue(id), []);
    assert.deepEqual(records.slice(flow.start).map(row => row.stage), flow.order);
    console.log(`PASS ${name}: ${flow.order.join(" -> ")}, queued input persisted once`);
  }
  for (const name of immediateScenarios) {
    const id = sessions[name];
    const mode = name === "append-goal" ? "goal" : "agent";
    const selected = name.startsWith("append-same") || mode === "goal" ? mode : "goal";
    const content = name + " additional details";
    flow = { name, start: records.length, order: ["agent", "agent"],
      release: Promise.withResolvers(), releaseReplacement: Promise.withResolvers() };
    await ipc("agentPrompt", { sessionId: id, content: name + " original request", startGoal: mode === "goal" });
    await until("original model request", () => records.length === flow.start + 1);
    const original = await readRun(id);
    assert.ok(original?.activeTurnId);
    const target = { sessionId: id, expectedTurnId: original.activeTurnId, composerMode: selected };
    try {
      const result = name.endsWith("-row")
        ? await ipc("agentQueuePrioritize", { ...target, turnId: (await ipc("agentQueuePush", {
          sessionId: id, content, startGoal: selected === "goal",
        })).id })
        : await ipc("agentSteer", { ...target, content });
      assert.equal(result.immediate, "appended");
      const beforeRelease = await readRun(id);
      assert.deepEqual([beforeRelease.id, beforeRelease.activeTurnId], [original.id, original.activeTurnId]);
      flow.release.resolve();
      await until("model request with added input", () => records.length === flow.start + 2);
      const running = await readRun(id);
      assert.deepEqual([running.id, running.activeTurnId, running.modeId], [original.id, original.activeTurnId, mode]);
      assert.equal(records.at(-1).user, content);
      const users = (await readSession(id)).messages.filter(({ role }) => role === "user");
      assert.deepEqual(users.map(row => row.content), [name + " original request", content]);
      assert.equal(users.at(-1).steering, true);
      if (mode === "goal") {
        assert.equal(running.input, name + " original request");
        await ipc("modesRunControl", { sessionId: id, runId: running.id, expectedRevision: running.revision, action: "stop" });
      }
    } finally {
      flow.release.resolve();
      flow.releaseReplacement.resolve();
    }
    await until("immediate input final reply", async () => !(await readRun(id))?.activeTurnId);
    assert.deepEqual(await readQueue(id), []);
    console.log("PASS " + name + ": plain message in the original turn");
  }

  const lateSession = sessions["late-start"];
  flow = { name: "late-start", start: records.length, order: ["agent", "draft"], release: Promise.withResolvers() };
  await ipc("agentPrompt", { sessionId: lateSession, content: "Finish the old Agent request" });
  await until("outgoing Agent request", () => records.length === flow.start + 1);
  const oldRun = await readRun(lateSession);
  flow.release.resolve();
  await until("terminal Agent workflow", async () => !(await readRun(lateSession)));
  const restarted = await ipc("agentSteer", { sessionId: lateSession, expectedTurnId: oldRun.activeTurnId,
    composerMode: "plan", content: "Draft a new plan", messageId: "fa0a44c0-2b41-49cf-a1eb-fadb1c1b8e18" });
  assert.equal(restarted.immediate, "started");
  assert.notEqual(restarted.turnId, oldRun.activeTurnId);
  const latePlan = await nextDecision(lateSession, 1);
  assert.equal(latePlan.modeId, "plan");
  assert.notEqual(latePlan.id, oldRun.id);
  const lateMessages = (await readSession(lateSession)).messages.filter(m => m.role === "user" && m.content === "Draft a new plan");
  assert.deepEqual(lateMessages.map(m => [m.id, m.turnId]), [["fa0a44c0-2b41-49cf-a1eb-fadb1c1b8e18", restarted.turnId]]);
  console.log("PASS late start: settled Agent followed by one new Plan turn");

  for (const name of stopScenarios) {
    const id = sessions[name];
    const rejected = name.endsWith("reject");
    flow = { name, start: records.length, approved: 1, order: ["draft", rejected ? "draft" : "implement"],
      releaseReplacement: Promise.withResolvers() };
    await selectChat(id);
    await ipc("agentPrompt", { sessionId: id, content: `${name} request`, messageId: `${name}-request` });
    const approval = await nextDecision(id, 1);
    try {
      await decide(id, approval, rejected ? "reject" : "approve", 1, rejected ? "Revision fixture feedback" : undefined);
      await until("selected branch is generating", () => records.length === flow.start + 2);
      const active = await readRun(id);
      assert.equal(active.id, approval.id);
      assert.ok(active.activeTurnId);
      await composerStop();
      await until("Plan and its reply have both stopped", async () =>
        !(await readRun(id)) && await evaluate('!document.querySelector(".stop-btn")'));
      await ipc("sessionConfigure", id, { mode: "goal" });
      assert.equal((await readSession(id)).mode, "goal");
      assert.ok((await readSession(id)).messages.some(message => message.content === `${name} request`));
      assert.equal(records.length, flow.start + 2);
      console.log(`PASS ${name}: actual Composer Stop closes Plan and permits Goal`);
    } finally { flow.releaseReplacement.resolve(); }
  }

  const goalBar = '[data-testid="mode-run-bar"]';
  for (const name of goalStopScenarios) {
    const id = sessions[name];
    const remove = name === "goal-pause-remove";
    flow = { name, start: records.length, order: remove ? ["agent", "agent"] : ["agent"],
      release: Promise.withResolvers(), releaseReplacement: Promise.withResolvers() };
    await selectChat(id);
    await ipc("agentPrompt", { sessionId: id, content: `${name} request`, startGoal: true });
    await until("first Goal round is generating", () => records.length === flow.start + 1);
    const original = await readRun(id);
    try {
      if (remove) {
        await composerStop();
        const paused = await until("Goal paused with no live claim", async () => {
          const run = await readRun(id);
          return run?.state === "paused" && !run.activeTurnId && run;
        });
        assert.deepEqual([paused.id, paused.input, paused.roundsCompleted], [original.id, original.input, original.roundsCompleted]);
        await click("resume Goal", `${goalBar} button`, ["Resume", "继续"]);
        await until("same Goal resumed", () => records.length === flow.start + 2);
        assert.equal((await readRun(id)).id, original.id);
        await click("open Goal removal confirmation", `${goalBar} button`, ["Remove", "移除"]);
        await click("confirm Goal removal", `${goalBar} button`, ["Remove run", "移除运行"]);
      } else {
        await click("open Goal stop confirmation", `${goalBar} button`, ["Stop run", "停止运行"]);
        await click("confirm explicit Goal stop", `${goalBar} button:not([aria-label])`, ["Stop run", "停止运行"]);
      }
      await until("Goal closed", async () => !(await readRun(id)));
      console.log(`PASS ${name}: explicit Goal control closes the exact run`);
    } finally { flow.release.resolve(); flow.releaseReplacement.resolve(); }
  }

  async function writeComposer(text) {
    assert.equal(await evaluate(`(() => {
      const input = document.querySelector('.composer-input');
      if (!input || input.getAttribute('contenteditable') !== 'true') return false;
      input.focus(); input.textContent = ${JSON.stringify(text)};
      input.dispatchEvent(new InputEvent('input', {bubbles:true,inputType:'insertText',data:input.textContent}));
      return true;
    })()`), true);
    await until("Composer has draft", () => evaluate('Boolean(document.querySelector(".send-btn:not(:disabled)"))'));
  }

  const lockedPlan = sessions["locked-plan-send"];
  flow = { name: "locked-plan-send", start: records.length, order: ["draft"] };
  await selectChat(lockedPlan);
  await writeComposer("Select Plan and send before the picker can re-render");
  await click("open mode picker", "button.composer-mode-chip");
  assert.equal(await evaluate(`(() => {
    const plan = [...document.querySelectorAll('[role=menuitemradio]')].find(button =>
      !button.disabled && ['Plan','规划'].includes(button.textContent.trim()));
    const send = document.querySelector('.send-btn:not(:disabled)');
    if (!plan || !send) return false;
    plan.click(); send.click();
    return true;
  })()`), true);
  const lockedReview = await nextDecision(lockedPlan, 1);
  assert.equal(lockedReview.modeId, "plan");
  assert.equal((await readSession(lockedPlan)).mode, "plan");
  assert.deepEqual(records.slice(flow.start).map(({ stage }) => stage), ["draft"]);
  console.log("PASS mode selection lock: immediate Composer Send starts exactly one Plan draft");

  const deferred = sessions["locked-deferred-plan"];
  flow = { name: "locked-deferred-plan", start: records.length, order: ["agent", "draft"], release: Promise.withResolvers() };
  await selectChat(deferred);
  await ipc("agentPrompt", { sessionId: deferred, content: "Hold the existing Agent reply" });
  try {
    await until("Agent reply held", () => records.length === flow.start + 1);
    await click("open mode picker during Agent", "button.composer-mode-chip");
    await click("choose Plan during Agent", "[role=menuitemradio]", ["Plan", "规划"]);
    await until("Plan selection displayed as pending", () => evaluate('Boolean(document.querySelector("button.composer-mode-chip[data-mode=plan]"))'));
    assert.equal((await readSession(deferred)).mode, "agent");
    await writeComposer("Send this only after Plan configuration is acknowledged");
    await click("send during pending mode selection", ".send-btn");
    assert.deepEqual(await readQueue(deferred), []);
    assert.equal(records.length, flow.start + 1);
  } finally { flow.release.resolve(); }
  const deferredReview = await nextDecision(deferred, 1);
  assert.equal(deferredReview.modeId, "plan");
  assert.deepEqual(records.slice(flow.start).map(({ stage }) => stage), ["agent", "draft"]);
  assert.deepEqual(await readQueue(deferred), []);
  console.log("PASS deferred mode selection: no old-mode queue dispatch, one Plan draft after Agent settles");

  console.log(`PASS ${APP_VERSION} Desktop, Host, and sidecar (${records.length} loopback requests)`);
} catch (error) {
  console.error(error);
  if (socket?.readyState === WebSocket.OPEN) {
    console.error(await evaluate(`({ title: document.title, ready: document.readyState,
      preload: Boolean(window.piDesktop), app: Boolean(window.__PI_DESKTOP__),
      shell: document.querySelector('.app-shell')?.className,
      text: document.body?.innerText.slice(0, 200) })`).catch(() => "Renderer diagnostics unavailable"));
  }
  if (output) console.error(output);
  throw error;
} finally {
  flow?.release?.resolve();
  flow?.releaseReplacement?.resolve();
  flow?.releaseInterlude?.resolve();
  flow?.releaseDraft?.resolve();
  await seed?.dispose();
  if (socket?.readyState === WebSocket.OPEN) {
    await raw("appQuit").catch(() => undefined);
    socket.close();
  }
  if (child?.pid && appExit) {
    const exitedWithin = (ms) => Promise.race([appExit.then(() => true), delay(ms, false, { ref: false })]);
    let exited = await exitedWithin(5000);
    if (!exited) {
      child.kill("SIGTERM");
      exited = await exitedWithin(3000);
    }
    if (!exited) {
      child.kill("SIGKILL");
      exited = await exitedWithin(3000);
    }
    // Descendants can keep inherited pipes open after Electron itself exits.
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    if (!exited) throw Error("Isolated Desktop did not exit after termination");
  }
  if (server.listening) {
    const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  }
}
