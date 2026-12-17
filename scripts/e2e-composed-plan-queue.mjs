#!/usr/bin/env node
/** Exercise the composed workflows in an isolated Desktop with a loopback provider. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { builtinModeSource } from "@pi-desktop/agent-runtime";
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
const legacyFolder = join(testRoot, ".pi", "modes", "goal");
mkdirSync(legacyFolder, { recursive: true });
const legacyGoal = builtinModeSource("goal").replace("maxTurns: 20", "maxTurns: 2");
writeFileSync(join(legacyFolder, "mode.md"), legacyGoal);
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
const handoffScenarios = ["goal-queue-handoff", "goal-queue-manual-pause"];
const inspectSource = modeRecipeSource("blank", { id: "inspect-queued", label: "Queued inspection" });
const silentSource = stringify({
  version: 3, id: "silent-test", ui: { icon: "workflow" }, entry: "work",
  stages: { work: { permission: "work", prompt: "Silent fixture stage.", output: ["history"],
    next: { onPass: "finish", onUnmet: "none", onInterrupt: "stop" } } },
});
const scenarios = [...queuedScenarios, ...immediateScenarios, ...stopScenarios, ...goalStopScenarios, ...switchScenarios, ...handoffScenarios,
  "silent-test",
  "late-start", "enter", "disabled", "revoked", "goal-acceptance", "failed-reply", "stopped-reply", "skip-disabled"];
const initialAcceptance = "- Deliver five chapters.";
const userAcceptance = "- 完成五章，每章附带校对记录。";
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
      : system.includes("You are drafting a plan.") ? "draft"
      : system.includes("Inspect the relevant material and report findings with their sources.") ? "inspect"
      : system.includes("You are in Goal mode.") && handoffScenarios.includes(flow.name) ? "goal" : "agent";
    const tools = (body.tools ?? []).map(({ function: tool }) => tool.name);
    const lastUser = body.messages.findLast(({ role }) => role === "user");
    const user = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content);
    const count = records.length - flow.start;
    assert.equal(stage, flow.order[count], `${flow.name}: unexpected request ${count + 1}`);
    let text = `${flow.name}: ${stage} reply`;
    if (flow.name === "silent-test") text = "HIDDEN_ASSISTANT_FIXTURE";
    if (flow.name === "agent" && count === 0) text = "Agent initial reply";
    let toolCalls;
    if (flow.name === "goal-acceptance") {
      assert.equal(tools.includes("InitializeGoalAcceptance"), count === 0);
      if (count === 0) {
        text = undefined;
        toolCalls = [{ index: 0, id: "initialize-acceptance", type: "function", function: {
          name: "InitializeGoalAcceptance", arguments: JSON.stringify({ acceptance: initialAcceptance }),
        } }];
      }
      if (count === 2) assert.ok(system.includes(userAcceptance), "The next claim did not use the user’s saved criteria");
    } else if (flow.name === "enter" && count === 0) {
      assert.ok(tools.includes("EnterPlanMode"));
      const writes = ["before-entry.txt", "after-entry.txt"].map((path) => ({ name: "Write", arguments: JSON.stringify({ path, content: "must not be written" }) }));
      text = undefined;
      toolCalls = [writes[0], { name: "EnterPlanMode", arguments: JSON.stringify({ objective: "Draft the handoff objective" }) }, writes[1]]
        .map((call, index) => ({ index, id: "entry-" + index, type: "function", function: call }));
    } else if (flow.name === "enter" && count === 1) {
      assert.ok(tools.includes("asktool"), "The claimed Plan draft must be able to clarify in-turn");
      assert.ok(!tools.includes("Write") && !tools.includes("Bash"));
      assert.match(system, /asktool/);
      text = undefined;
      toolCalls = [{ index: 0, id: "clarify-scope", type: "function", function: {
        name: "asktool", arguments: JSON.stringify({ questions: [{ question: "Which scope?", options: ["Local only", "Both"] }] }),
      } }];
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
        assert.ok(body.messages.some(m => m.role === "tool" && JSON.stringify(m.content).includes("Local only")));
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
    if (stage === "inspect") {
      assert.ok(tools.includes("Read"), "The queued inspection uses its own mode, not the tool-free legacy interlude");
      assert.ok(!tools.includes("Write") && !tools.includes("Bash"), "Inspection cannot inherit work-stage permissions");
      assert.equal(user, flow.queuedContent, "This is the independent queued input");
    }
    if (stage === "goal") assert.ok(system.includes(flow.objective), "Goal must keep its original objective");
    records.push({ stage, user });
    if (flow.gates) await flow.gates[count].promise;
    if (count === 0 && flow.release) await flow.release.promise;
    if (count === 1 && flow.releaseReplacement) await flow.releaseReplacement.promise;
    if (count === 2 && flow.releaseGoalFinal) await flow.releaseGoalFinal.promise;
    if ((stage === "interlude" || stage === "inspect") && flow.releaseInterlude) await flow.releaseInterlude.promise;
    if (stage === "draft" && flow.releaseDraft) await flow.releaseDraft.promise;
    if (stage === "interlude" && flow.name === "failed-reply") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Interlude fixture error", type: "invalid_request_error" } }));
      return;
    }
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
const readOpenRuns = async (id) => (await ipc("modesRunListOpen", id)).runs;
const control = (sessionId, run, action) => ipc("modesRunControl", {
  sessionId, runId: run.id, expectedRevision: run.revision, action,
});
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

// Issue both operations in a single renderer task, before modes.changed can
// refresh the click target. Both RPC orders must stop the original turn once.
async function stopDuringBudgetEdit(sessionId, run) {
  const edit = { sessionId, runId: run.id, expectedRevision: run.revision,
    budget: { maxTurns: run.maxTurns === 19 ? 18 : 19, maxTokens: run.maxTokens ?? null } };
  const result = await until("Stop available during budget edit", () => evaluate(`(async () => {
    const stop = document.querySelector('.stop-btn:not(:disabled)');
    if (!stop) return false;
    const pending = window.piDesktop.invoke(window.piDesktop.channels.invoke.modesRunUpdate, ${JSON.stringify(edit)});
    stop.click();
    return await pending;
  })()`));
  if (!result.ok) {
    assert.equal(result.error.code, "MODE_REVISION_CONFLICT", "Only an earlier Stop may supersede the edit");
    return;
  }
  const updated = result.data.run;
  assert.deepEqual([updated.id, updated.stageId, updated.activeTurnId, updated.revision],
    [run.id, run.stageId, run.activeTurnId, run.revision + 1]);
}

async function selectMode(id, ...labels) {
  await click("open Composer mode picker", "button.composer-mode-chip");
  await click(`select ${id}`, ".composer-mode-menu [role=menuitemradio]", labels);
  await until(`selected Composer mode ${id}`, () => evaluate(
    `Boolean(document.querySelector('button.composer-mode-chip[data-mode="${id}"]'))`,
  ));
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

async function sendComposer(text) {
  await writeComposer(text);
  await click("Composer Send button", ".send-btn");
}

async function sendComposerNow(text) {
  await writeComposer(text);
  await evaluate(`document.querySelector('.composer-input').dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', altKey: true, bubbles: true, cancelable: true }))`);
}

const readComposer = () => evaluate("document.querySelector('.composer-input')?.textContent");

async function expectDraftWarning(send, text, messages) {
  // The queue and child locks intentionally show the same message. Distinguish
  // the new toast from any previous one still open in this chat.
  await evaluate("window.__existingPlanToasts = new Set(document.querySelectorAll('.toast-message')); true");
  await send(text);
  await until(`localized warning and retained Composer draft: ${text}`, () => evaluate(`
    document.querySelector('.composer-input')?.textContent === ${JSON.stringify(text)} &&
    [...document.querySelectorAll('.toast-message')].some(node => !window.__existingPlanToasts.has(node) &&
      ${JSON.stringify(messages)}.includes(node.textContent.trim()))
  `));
  await evaluate("delete window.__existingPlanToasts");
}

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
  const silent = parseComposedModeDefinition(parse(silentSource), "", { source: "user" });
  assert.ok(silent.ok);
  assert.ok(custom.ok && manual.ok && terminal.ok);
  for (const name of scenarios) {
    const recipe = name === "silent-test" ? silent : name === "manual" ? manual : name === "terminal" ? terminal : name.startsWith("custom-") ? custom : undefined;
    const agent = ["agent", "late-start", "enter", "disabled", "revoked", ...immediateScenarios, ...switchScenarios].includes(name);
    const mode = name.startsWith("goal-") ? "goal" : recipe?.definition.id ?? (agent ? "agent" : "plan");
    const { session } = await seed.call("session.create", { title: name, projectPath: work, providerId: provider.id, modelId: "fixture", mode: "agent" });
    sessions[name] = session.id;
    await seed.call("session.configure", { id: session.id, mode, permissionMode: "ask", thinkingLevel: "off",
      ...(recipe ? { modeSnapshot: recipe.definition } : {}) });
  }
  // Preserve coverage of untagged rows restored from older profiles. Newly
  // composed messages enter the queue with their selected mode instead.
  const legacyPlan = parseComposedModeDefinition(parse(modeRecipeSource("plan", { id: "plan", label: "Plan" })), "", { source: "builtin" });
  assert.ok(legacyPlan.ok);
  for (const name of ["manual", "failed-reply", "stopped-reply"]) {
    const sessionId = sessions[name];
    const { turnId } = await seed.call("session.beginTurn", { sessionId });
    const { run: seeded } = await seed.call("modes.start", { sessionId, turnId, input: `${name} request`,
      ...(name === "manual" ? {} : { modeSnapshot: legacyPlan.definition }) });
    const submission = await seed.call("modes.completeStage", { sessionId, turnId, runId: seeded.id, input: seeded.input,
      summary: "Draft awaiting approval", artifacts: { plan: "# Exact plan 1\n\nReview the fixture." } });
    assert.equal(submission.status, "awaiting_approval");
    await seed.call("session.endTurn", { turnId, status: "completed", createNotification: false });
    await seed.call("modes.settleTurn", { sessionId, runId: seeded.id, turnId, outcome: "completed" });
    await seed.call("session.queuePush", { sessionId, content: `${name} queued message`, principal: "desktop", permissionMode: "ask",
      userMessageId: `${name}-queued`, inputHash: "restored-ordinary-message" });
  }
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
  // Chromium can emit more than the diagnostic tail between polls on Linux.
  // Retain the endpoint independently, including when its line spans chunks.
  let devtoolsOrigin;
  for (const stream of [child.stdout, child.stderr]) {
    let partial = "";
    stream.on("data", chunk => {
      const text = partial + chunk;
      devtoolsOrigin ??= /DevTools listening on ws:\/\/(127\.0\.0\.1:\d+)\/devtools\/browser\//i.exec(text)?.[1];
      partial = text.slice(-128);
      output = (output + chunk).slice(-4000);
    });
  }
  const page = await until("Desktop renderer", async () => {
    if (!devtoolsOrigin) return undefined;
    const targets = await fetch(`http://${devtoolsOrigin}/json/list`, { signal: AbortSignal.timeout(2000) }).then(r => r.json());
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
  const { catalogs } = await import("../packages/i18n/dist/index.js");
  const notices = Object.values(catalogs).map(locale => locale.modes.override.startup);
  await until("localized legacy migration toast", () => evaluate(
    `Array.from(document.querySelectorAll('.toast-message')).some(node => ${JSON.stringify(notices)}.includes(node.textContent.trim()))`,
  ));
  console.log("PASS localized migration notice on startup");
  const getGoal = catalog => {
    const rows = catalog.modes.filter(mode => mode.id === "goal");
    assert.equal(rows.length, 1);
    return rows[0];
  };
  const beforeSwitch = getGoal(await ipc("modesCatalog"));
  assert.equal(beforeSwitch.override?.legacy?.maxTurns, 2);
  assert.equal(beforeSwitch.override?.notice, true);
  assert.equal((await ipc("modesRead", "goal")).source, legacyGoal);
  const choose = async (row, selection) => getGoal(await ipc("modesSelectBuiltin", "goal", selection, row.override.fingerprint));
  const shippedGoal = await choose(beforeSwitch, "builtin");
  assert.equal(shippedGoal.readOnly, true);
  assert.equal(shippedGoal.override.builtin.maxTurns, 20);
  assert.equal((await raw("modesWrite", { id: "goal", source: legacyGoal })).ok, false);
  const restored = await choose(shippedGoal, "legacy");
  assert.equal(restored.override.notice, false);
  assert.equal((await ipc("modesRead", "goal")).source, legacyGoal);
  assert.equal(readFileSync(join(legacyFolder, "mode.md"), "utf8"), legacyGoal);
  await choose(restored, "builtin");
  console.log("PASS one Goal entry and reversible legacy selection over real Desktop IPC");
  await ipc("settingsSet", { ...(await ipc("settingsGet")), language: "en", autoGenerateTitle: false });

  for (const [id, label] of Object.entries({ agent: "Agent", plan: "Plan", goal: "Goal" })) {
    const { source } = await ipc("modesBundleRead", id);
    assert.equal(source, modeRecipeSource(id, { id, label }), "Stale packaged recipe: " + id);
    const manifest = parse(source);
    for (const stage of Object.values(manifest.stages)) {
      assert.ok([stage.output].flat().includes("reply"));
      assert.ok(!("repeat" in stage) && !("context" in stage));
    }
    if (id === "plan") assert.ok(manifest.stages.implement.inputs.includes("approved:plan"));
    if (id === "goal") assert.equal(manifest.stages.work.gates[0].check.name, "check:evidence");
    console.log("PASS shipped YAML matches source: " + label);
  }

  await ipc("modesBundleWrite", { id: "aaa", source: customSource, prompt: "" });
  await ipc("modesBundleWrite", { id: "aaa-manual", source: manualSource, prompt: "" });
  await ipc("modesBundleWrite", { id: "aaa-terminal", source: terminalSource, prompt: "" });
  await ipc("modesBundleWrite", { id: "silent-test", source: silentSource, prompt: "" });
  await ipc("modesBundleWrite", { id: "inspect-queued", source: inspectSource, prompt: "" });

  const modeCatalog = (await ipc("modesCatalog")).modes;
  assert.deepEqual(["goal", "aaa", "inspect-queued"].map(id =>
    modeCatalog.find(entry => entry.id === id)?.hasStageTransition === true), [true, true, false],
  "Goal's self-transition is staged; a terminal inspection is not");
  const chatNotices = (key) => Object.values(catalogs).map(locale => locale.chat[key]);

  for (const name of handoffScenarios) {
    const id = sessions[name];
    const manualPause = name.endsWith("manual-pause");
    const objective = `${name} original Goal objective`;
    const childInput = `${name} queued Aaa request`;
    const inspection = "Inspect a separate question before Aaa implementation";
    const appended = "Additional implementation detail, not an inspection";
    const rejected = ["Do not enqueue this second staged task", "Do not enqueue while Aaa is running"];
    const order = manualPause ? ["goal", "draft", "implement"] : ["goal", "draft", "inspect", "implement", "implement", "goal"];
    const gates = order.map(() => Promise.withResolvers());
    flow = { name, objective, queuedContent: inspection, start: records.length, approved: 1, order, gates };
    const request = (index) => until(`${name}: provider request ${index + 1} (${order[index]})`, () =>
      records[flow.start + index]);

    await selectChat(id);
    await ipc("agentPrompt", { sessionId: id, content: objective, startGoal: true });
    await request(0);
    const goal = await readRun(id);
    assert.deepEqual([goal.modeId, goal.currentRound, goal.roundsCompleted], ["goal", 1, 0]);
    assert.ok(goal.activeTurnId);
    await selectMode("aaa", "Aaa");
    if (!manualPause) {
      await expectDraftWarning(sendComposerNow, "Do not steer a staged request into Goal", chatNotices("sendNowStagedUnavailable"));
      assert.deepEqual(await readQueue(id), []);
    }
    await sendComposer(childInput);
    const queued = await until("ordinary Aaa send enters the queue before Goal round 1 settles", async () => {
      const rows = await readQueue(id);
      return rows.find(row => row.content === childInput);
    }, 8000);
    assert.deepEqual([queued.queuedModeId, queued.queuedStaged], ["aaa", true]);
    await until("accepted Aaa draft cleared", async () => (await readComposer()) === "");
    if (!manualPause) {
      await expectDraftWarning(sendComposer, rejected[0], chatNotices("modeNestedStagedLocked"));
    }
    await selectMode("agent", "Agent", "智能体", "智能體");
    await until("Agent selection saved before releasing Goal", async () => (await readSession(id)).mode === "agent");
    await until("queued Aaa does not offer Send now after selecting Agent", () => evaluate(`
      [...document.querySelectorAll('[data-testid="queued-prompt"]')].some(row =>
        row.querySelector('.composer-queued-prompt-text')?.textContent === ${JSON.stringify(childInput)} &&
        row.querySelector('.composer-queued-prompt-send-now')?.disabled)
    `));
    const afterSwitch = await readQueue(id);
    assert.deepEqual(afterSwitch, [queued], "Selecting Agent must not reclassify or replace the pending Aaa");
    assert.equal((await readRun(id)).activeTurnId, goal.activeTurnId);
    assert.equal(records.length, flow.start + 1);

    gates[0].resolve();
    assert.equal((await request(1)).user, childInput);
    const child = await readRun(id);
    assert.deepEqual([child.modeId, child.input, child.nestedKind, child.parentRunId], ["aaa", childInput, "staged", goal.id]);
    assert.ok(child.activeTurnId && child.activeTurnId !== goal.activeTurnId);
    const parked = (await readOpenRuns(id)).find(run => run.id === goal.id);
    assert.deepEqual([parked.state, parked.roundsCompleted, parked.activeTurnId], ["paused", 1, undefined]);
    if (manualPause) {
      const paused = (await control(id, parked, "pause")).run;
      assert.equal(paused.state, "paused");
      assert.ok(paused.revision > parked.revision, "Manual Pause cancels the already-parked parent's automatic return");
    } else {
      await selectMode("plan", "Plan", "规划", "規劃");
      await expectDraftWarning(sendComposer, rejected[1], chatNotices("modeNestedStagedLocked"));
      assert.deepEqual(await readQueue(id), []);
      await selectMode("inspect-queued", "Queued inspection");
      await sendComposer(inspection);
      const pendingInspection = await until("independent inspection queued while Aaa drafts", async () => (await readQueue(id))[0]);
      assert.deepEqual([pendingInspection.content, pendingInspection.queuedModeId, pendingInspection.queuedStaged],
        [inspection, "inspect-queued", false]);
      await selectMode("agent", "Agent", "智能体", "智能體");
      await until("Agent selection saved before approval", async () => (await readSession(id)).mode === "agent");
    }
    gates[1].resolve();
    const approval = await nextDecision(id, 1);
    assert.equal(approval.id, child.id);
    assert.equal(approval.roundsCompleted, 0);
    assert.deepEqual((await readQueue(id)).map(row => row.content), manualPause ? [] : [inspection]);
    assert.equal(records.length, flow.start + 2, "No dispatch before the exact Aaa approval");
    await decide(id, approval, "approve", 1);

    if (manualPause) {
      await request(2);
      gates[2].resolve();
      const left = await until("Aaa finished without resuming the manually paused parent", async () => {
        const open = await readOpenRuns(id);
        const { status } = await ipc("agentGetStatus", id);
        return open.length === 1 && open[0].id === goal.id && status?.isRunning === false && open[0];
      });
      assert.deepEqual([left.state, left.activeTurnId, left.input, left.roundsCompleted], ["paused", undefined, objective, 1]);
      await control(id, left, "stop");
    } else {
      assert.equal((await request(2)).user, inspection);
      const independent = await readRun(id);
      assert.deepEqual([independent.modeId, independent.parentRunId, independent.nestedKind], ["inspect-queued", child.id, "single"]);
      assert.ok(independent.activeTurnId && independent.activeTurnId !== child.activeTurnId);
      gates[2].resolve();
      await request(3);
      const implementation = await readRun(id);
      assert.deepEqual([implementation.id, implementation.stageId, implementation.roundsCompleted], [child.id, "implement", 1]);
      await selectMode("inspect-queued", "Queued inspection");
      await sendComposerNow(appended);
      const steering = await until("plain steering message persisted in Aaa implementation", async () =>
        (await readSession(id)).messages.find(row => row.role === "user" && row.content === appended));
      assert.deepEqual([steering.turnId, steering.steering], [implementation.activeTurnId, true]);
      assert.deepEqual(await readQueue(id), []);
      gates[3].resolve();
      assert.equal((await request(4)).user, appended);
      assert.equal((await readRun(id)).activeTurnId, implementation.activeTurnId, "Send now did not start an inspection");
      gates[4].resolve();
      await request(5);
      const resumed = await readRun(id);
      assert.deepEqual([resumed.id, resumed.modeId, resumed.input, resumed.currentRound, resumed.roundsCompleted],
        [goal.id, "goal", objective, 2, 1]);
      assert.ok(resumed.activeTurnId && resumed.activeTurnId !== goal.activeTurnId);
      await control(id, resumed, "stop");
      gates[5].resolve();
    }
    await until("all runs settled after test cleanup", async () => (await readOpenRuns(id)).length === 0);
    assert.deepEqual(await readQueue(id), []);
    const users = (await readSession(id)).messages.filter(row => row.role === "user");
    assert.deepEqual(users.map(row => row.content), manualPause ? [objective, childInput] : [objective, childInput, inspection, appended]);
    assert.deepEqual(records.slice(flow.start).map(row => row.stage), order);
    console.log(`PASS ${name}: ${order.join(" -> ")}, original Goal ${manualPause ? "stays paused" : "resumes"}`);
  }

  const enterSession = sessions.enter;
  await evaluate(`(() => {
    window.__planAskOff = window.piDesktop.on(window.piDesktop.channels.event.agentMessage, envelope => {
      if (envelope.sessionId === ${JSON.stringify(enterSession)} && envelope.event.type === "asktool_request") {
        window.__planAsk = envelope.event.request;
      }
    });
  })()`);
  flow = { name: "enter", start: records.length, approved: 1, order: ["agent", "draft", "draft", "implement"],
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
  const ask = await until("Plan clarification", () => evaluate("window.__planAsk"));
  const clarifying = await readRun(enterSession);
  assert.equal(clarifying.activeTurnId, original.activeTurnId);
  assert.equal(clarifying.stageUsage.roundsCompleted, 0);
  assert.equal(clarifying.workflowDecision, undefined);
  await evaluate("window.__planAskOff()");
  await ipc("askToolResolve", { sessionId: enterSession, requestId: ask.requestId, answers: [["Local only"]] });
  const entered = await nextDecision(enterSession, 1);
  assert.equal(entered.id, clarifying.id);
  assert.equal(entered.workflowDecision.artifactRevision, 1);
  console.log("PASS in-turn Plan clarification precedes a separate artifact approval");
  assert.equal(entered.roundsCompleted, 0);
  assert.equal(entered.currentRound, 1);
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
      : rejected ? ["draft", "inspect", "draft", "implement"] : ["draft", "inspect", "implement"];
    flow = { name, start: records.length, approved: rejected ? 2 : 1, order, queuedContent };
    let initialTurnId;
    if (name !== "manual") {
      flow.release = Promise.withResolvers();
      await ipc("agentPrompt", { sessionId: id, content: `${name} initial user request`, messageId: `${name}-request` });
      await until("initial model request", () => records.length === flow.start + 1);
      initialTurnId = (await readRun(id)).activeTurnId;
    }
    try {
      if (name !== "manual") {
        const selected = ["agent", "terminal"].includes(name) ? "agent" : "inspect-queued";
        const entry = await ipc("agentQueuePush", { sessionId: id, queuedModeId: selected, content: queuedContent, userMessageId: name + "-queued" });
        assert.equal(entry.content, queuedContent);
        assert.deepEqual([entry.queuedModeId, entry.queuedStaged], [selected, false]);
      }
      assert.deepEqual((await readQueue(id)).map(row => row.content), [queuedContent]);
    } finally { flow.release?.resolve(); }
    if (detached) {
      const pending = await nextDecision(id, 1);
      assert.equal(pending.roundsCompleted, 0, "Model reply ended, not the workflow round");
      if (name === "approve") {
        const before = await readQueue(id);
        const held = await ipc("agentQueuePrioritize", { sessionId: id, expectedTurnId: initialTurnId,
          composerMode: "goal", turnId: before[0].id });
        assert.equal(held.immediate, "waiting");
        assert.deepEqual(await readQueue(id), before, "Send now must keep the row, its mode, and its queue position");
        assert.deepEqual((await readRun(id)).workflowDecision, pending.workflowDecision);
        assert.equal(records.length, flow.start + 1);
        const direct = await ipc("agentSteer", { sessionId: id, expectedTurnId: initialTurnId, composerMode: "goal",
          content: "Keep in the normal queue", messageId: "held-direct" });
        assert.equal(direct.immediate, "waiting");
        assert.equal(direct.queued, true);
        assert.equal((await readQueue(id)).find(row => row.id === direct.turnId).priority, undefined);
        assert.equal(records.length, flow.start + 1);
        await ipc("agentQueueRemove", { turnId: direct.turnId });
        for (const mode of ["plan", "agent", "goal", "aaa"]) {
          await ipc("sessionConfigure", id, { mode });
          assert.equal((await readSession(id)).mode, mode);
          const delayed = await ipc("agentPrompt", { sessionId: id, content: "Wait for review in " + mode, startGoal: mode === "goal" });
          assert.equal(delayed.queued, true);
          const row = (await readQueue(id)).find(({ id }) => id === delayed.turnId);
          assert.equal(row?.content, "Wait for review in " + mode);
          assert.equal(Boolean(row.startGoal), mode === "goal");
          assert.equal(row.queuedModeId, mode);
          assert.equal(records.length, flow.start + 1);
          const waiting = await readRun(id);
          assert.deepEqual([waiting.id, waiting.workflowDecision, waiting.roundsCompleted],
            [pending.id, pending.workflowDecision, 0]);
          await ipc("agentQueueRemove", { turnId: delayed.turnId });
        }
        console.log("PASS all mode selections: ordinary sends remain queued until the frozen approval");
        console.log("PASS still-open workflow: warning outcome, no new turn or promotion");
      }
      await ipc("sessionConfigure", id, { mode: "agent" });
      assert.equal((await readSession(id)).mode, "agent");
      assert.deepEqual((await readRun(id)).workflowDecision, pending.workflowDecision);
    }
    if (name === "terminal") {
      const pending = await nextDecision(id, 1);
      assert.deepEqual((await readQueue(id)).map(row => row.content), [queuedContent]);
      assert.equal(records.length, flow.start + 1, "A terminal approval holds the queue without a stage jump");
      assert.equal((await decide(id, pending, "approve", 1)).run.state, "finished");
    } else if (name !== "agent") {
      const pending = await nextDecision(id, 1);
      assert.deepEqual((await readQueue(id)).map(row => row.content), [queuedContent]);
      assert.equal(records.length, flow.start + (name === "manual" ? 0 : 1));
      flow.releaseInterlude = Promise.withResolvers();
      const chosen = await decide(id, pending, rejected ? "reject" : "approve", 1, rejected ? "Revision fixture feedback" : undefined);
      assert.equal(chosen.run.roundsCompleted, pending.roundsCompleted + 1);
      if (name === "manual") {
        assert.equal(chosen.run.workflowDecision.kind, "start");
        const stale = await raw("modesRunResolve", { sessionId: id, runId: pending.id, expectedRevision: chosen.run.revision, action: "start", artifactRevision: 2 });
        assert.equal(stale.ok, false);
        assert.deepEqual((await readQueue(id)).map(row => row.content), [queuedContent]);
        assert.equal(records.length, flow.start);
        for (const mode of ["agent", "aaa"]) {
          await ipc("sessionConfigure", id, { mode });
          const waiting = await ipc("agentPrompt", { sessionId: id, content: `Wait for manual Start in ${mode}` });
          assert.equal(waiting.queued, true);
          assert.equal((await readQueue(id)).find(row => row.id === waiting.turnId)?.queuedModeId, mode);
          assert.deepEqual((await readRun(id)).workflowDecision, chosen.run.workflowDecision);
          assert.equal(records.length, flow.start);
          await ipc("agentQueueRemove", { turnId: waiting.turnId });
        }
        await ipc("sessionConfigure", id, { mode: "agent" });
        assert.equal((await decide(id, chosen.run, "start", 1)).run.roundsCompleted, chosen.run.roundsCompleted);
      }
      try {
        const expected = flow.start + (name === "manual" ? 1 : 2);
        await until("independent queued reply", () => records.length === expected);
        const held = (await readOpenRuns(id)).find(run => run.id === pending.id);
        assert.ok(held, "The workflow remains open while an independent reply runs");
        assert.deepEqual([held.stageId, held.activeTurnId, held.roundsCompleted, held.tokensUsed],
          [rejected ? "draft" : "implement", undefined, chosen.run.roundsCompleted, pending.tokensUsed]);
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
    const selected = name.startsWith("append-same") || mode === "goal" ? "agent" : "inspect-queued";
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
          sessionId: id, queuedModeId: selected, content,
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
      // Dispatch and the persistence outbox run independently. Hold the second
      // reply until the appended row is durable, then check order and identity.
      const users = await until("persisted steering input", async () => {
        const rows = (await readSession(id)).messages.filter(({ role }) => role === "user");
        return rows.some(row => row.content === content) && rows;
      });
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
    assert.deepEqual((await readSession(id)).messages.filter(row => row.role === "user").map(row => row.content),
      [name + " original request", content]);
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
  assert.deepEqual([restarted.immediate, restarted.queued], ["waiting", true]);
  const latePlan = await nextDecision(lateSession, 1);
  assert.equal(latePlan.modeId, "plan");
  assert.notEqual(latePlan.id, oldRun.id);
  const lateMessages = (await readSession(lateSession)).messages.filter(m => m.role === "user" && m.content === "Draft a new plan");
  assert.deepEqual(lateMessages.map(m => [m.id, Boolean(m.steering)]), [["fa0a44c0-2b41-49cf-a1eb-fadb1c1b8e18", false]]);
  assert.ok(lateMessages[0].turnId && lateMessages[0].turnId !== oldRun.activeTurnId);
  assert.deepEqual(await readQueue(lateSession), []);
  console.log("PASS late start: staged input uses the normal queue and starts exactly one distinct Plan turn");
  const goalSession = sessions["goal-acceptance"];
  flow = { name: "goal-acceptance", start: records.length, order: ["agent", "agent", "agent"],
    releaseReplacement: Promise.withResolvers(), releaseGoalFinal: Promise.withResolvers() };
  await ipc("agentPrompt", { sessionId: goalSession, content: "Write five chapters", startGoal: true });
  try {
    const initialized = await until("Goal criteria initialized through its tool", async () => {
      const run = await readRun(goalSession);
      return run?.activeTurnId && run.details?.acceptance === initialAcceptance && run;
    });
    const updated = await ipc("modesRunUpdate", { sessionId: goalSession, runId: initialized.id,
      expectedRevision: initialized.revision, acceptance: userAcceptance });
    assert.equal(updated.run.details.acceptance, userAcceptance);
    assert.equal((await readRun(goalSession)).details.acceptance, userAcceptance);
    assert.equal((await raw("modesRunUpdate", { sessionId: goalSession, runId: initialized.id,
      expectedRevision: initialized.revision, acceptance: "Stale writer" })).ok, false);
  } finally { flow.releaseReplacement.resolve(); }
  await until("next Goal claim used edited criteria", () => records.length === flow.start + 3);
  const current = await readRun(goalSession);
  assert.equal(current.details.acceptance, userAcceptance);
  if (current.activeTurnId) await ipc("modesRunControl", { sessionId: goalSession, runId: current.id,
    expectedRevision: current.revision, action: "stop" });
  flow.releaseGoalFinal.resolve();
  console.log("PASS Goal acceptance: initialized once, changed via user IPC, next claim uses saved text");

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
      if (rejected) await stopDuringBudgetEdit(id, active);
      else await composerStop();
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
      if (!remove) {
        await click("open mode picker during Goal", "button.composer-mode-chip");
        const labels = await until("Goal mode menu", () => evaluate(
          'document.querySelector(".composer-mode-menu [role=menuitemradio]") && [...document.querySelectorAll(".composer-mode-menu button")].map(b => b.textContent.trim())'));
        assert.equal(labels.filter(label => ["Plan", "规划"].includes(label)).length, 1);
        assert.ok(!labels.some(label => /Goal.*Plan/i.test(label)));
        await click("choose ordinary Plan during Goal", "[role=menuitemradio]", ["Plan", "规划"]);
        await until("Plan selection pending during Goal", () => evaluate('Boolean(document.querySelector("button.composer-mode-chip[data-mode=plan]"))'));
        const live = await readRun(id);
        assert.deepEqual([live.id, live.activeTurnId, live.revision], [original.id, original.activeTurnId, original.revision]);
        assert.equal(records.length, flow.start + 1);
        console.log("PASS ordinary Plan selection leaves the active Goal unchanged");
      }
      if (remove) {
        await stopDuringBudgetEdit(id, original);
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

  for (const name of ["failed-reply", "stopped-reply"]) {
    const id = sessions[name];
    flow = { name, start: records.length, approved: 1, order: ["interlude", "implement"],
      releaseInterlude: Promise.withResolvers() };
    await selectChat(id);
    assert.deepEqual((await readQueue(id)).map(row => [row.content, row.queuedModeId]), [[`${name} queued message`, undefined]]);
    const pending = await nextDecision(id, 1);
    const { run: chosen } = await decide(id, pending, "approve", 1);
    await until("restored legacy queued answer", () => records.length === flow.start + 1);
    if (name === "stopped-reply") await composerStop();
    else flow.releaseInterlude.resolve();
    const held = await until("manual recovery after interrupted answer", async () => {
      const run = await readRun(id);
      return run?.workflowDecision?.kind === "start" && run;
    });
    flow.releaseInterlude.resolve();
    assert.deepEqual([held.id, held.stageId, held.roundsCompleted, held.tokensUsed, held.lastError],
      [pending.id, "implement", chosen.roundsCompleted, chosen.tokensUsed, "MODE_INTERLUDE_INTERRUPTED"]);
    assert.equal(records.length, flow.start + 1);
    await click("resume authorized work", '[data-testid="mode-decision-card"] button');
    await until("implementation after explicit confirmation", async () =>
      records.length === flow.start + 2 && !(await readRun(id)));
    assert.deepEqual(records.slice(flow.start).map(row => row.stage), flow.order);
    console.log("PASS " + name + ": no automatic work, explicit Start preserves the approved revision");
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

  const skipId = sessions["skip-disabled"];
  flow = { name: "skip-disabled", start: records.length, approved: 1, order: ["draft", "agent", "implement"], release: Promise.withResolvers() };
  await selectChat(skipId);
  await ipc("agentPrompt", { sessionId: skipId, content: "Review before switch" });
  await until("prepare skip fixture", () => records.length === flow.start + 1);
  await ipc("agentQueuePush", { sessionId: skipId, content: "Unavailable Goal", startGoal: true });
  await ipc("agentQueuePush", { sessionId: skipId, queuedModeId: "agent", content: "Send the ordinary follow-up" });
  flow.release.resolve();
  const skipDecision = await nextDecision(skipId, 1);
  await ipc("modesSetEnabled", "goal", false);
  try {
    await decide(skipId, skipDecision, "approve", 1);
    await until("unavailable mode notice explains removal and best-effort recall", () => evaluate(
      `Array.from(document.querySelectorAll('.toast.warning .toast-message')).some(node => {
        const text = node.textContent;
        return text.includes('goal') && text.includes('skip-disabled') && text.includes('↑') &&
          (text.includes('not run') && text.includes('removed from the queue') ||
           text.includes('未执行') && text.includes('已从队列移除'));
      })`));
    await until("ordinary follow-up delivered", async () => records.length === flow.start + 3 && !(await readRun(skipId)));
    const detail = await readSession(skipId);
    assert.deepEqual(detail.messages.filter(m => m.role === "user").map(m => m.content),
      ["Review before switch", "Send the ordinary follow-up"]);
    assert.deepEqual(await readQueue(skipId), []);
    console.log("PASS disabled queued Goal skipped with notice; next eligible message delivered once");
  } finally { await ipc("modesSetEnabled", "goal", true); }

  const deferred = sessions["locked-deferred-plan"];
  flow = { name: "locked-deferred-plan", start: records.length, order: ["agent", "draft"], release: Promise.withResolvers() };
  await selectChat(deferred);
  await ipc("agentPrompt", { sessionId: deferred, content: "Hold the existing Agent reply" });
  try {
    await until("Agent reply held", () => records.length === flow.start + 1);
    await selectMode("plan", "Plan", "规划", "規劃");
    const deferredInput = "Send using the Plan selection while Agent is still replying";
    await sendComposer(deferredInput);
    const admitted = await until("Plan queued using the selected mode during Agent", async () => (await readQueue(deferred))[0]);
    assert.deepEqual([admitted.content, admitted.queuedModeId, admitted.queuedStaged], [deferredInput, "plan", true]);
    assert.equal(records.length, flow.start + 1);
  } finally { flow.release.resolve(); }
  const deferredReview = await nextDecision(deferred, 1);
  assert.equal(deferredReview.modeId, "plan");
  assert.deepEqual(records.slice(flow.start).map(({ stage }) => stage), ["agent", "draft"]);
  assert.deepEqual(await readQueue(deferred), []);
  console.log("PASS active mode selection: Plan queued while Agent replied, then exactly one Plan draft");

  const silentId = sessions["silent-test"];
  await selectChat(silentId);
  flow = { name: "silent-test", start: records.length, order: ["agent"] };
  await evaluate(`(() => {
    window.__silentLeak = false;
    window.__silentEnd = false;
    window.__silentOff = window.piDesktop.on(window.piDesktop.channels.event.agentMessage, envelope => {
      if (envelope.sessionId !== ${JSON.stringify(silentId)}) return;
      if (envelope.event.type === "agent_end") window.__silentEnd = true;
      if (JSON.stringify(envelope).includes("HIDDEN_ASSISTANT_FIXTURE")) window.__silentLeak = true;
    });
    window.__silentObserver = new MutationObserver(records => {
      if (records.some(r => [r.target, ...r.addedNodes].some(n => n.textContent?.includes("HIDDEN_ASSISTANT_FIXTURE")))) window.__silentLeak = true;
    });
    window.__silentObserver.observe(document.body, { characterData: true, childList: true, subtree: true });
  })()`);
  await ipc("agentPrompt", { sessionId: silentId, content: "Keep this user request" });
  await until("silent step settled", async () => records.length === flow.start + 1 && !(await readRun(silentId)));
  const silentHistory = (await readSession(silentId)).messages;
  assert.ok(silentHistory.some(m => m.content === "Keep this user request"));
  assert.ok(!silentHistory.some(m => JSON.stringify(m).includes("HIDDEN_ASSISTANT_FIXTURE")));
  await until("public terminal event", () => evaluate("window.__silentEnd"));
  assert.equal(await evaluate('window.__silentOff(); window.__silentObserver.disconnect(); window.__silentLeak'), false);
  console.log("PASS silent stage: no live or persisted assistant body");

  console.log(`PASS ${APP_VERSION} Desktop, Host, and sidecar (${records.length} loopback requests)`);
} catch (error) {
  if (process.env.GITHUB_ACTIONS === "true") {
    const reason = String(error).split("\n")[0].slice(0, 240).replaceAll("%", "%25").replaceAll("\r", "%0D");
    console.error(`::error title=Composed workflow E2E::${flow?.name ?? "startup"} (requests: ${records.length}): ${reason}`);
  }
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
  for (const gate of flow?.gates ?? []) gate.resolve();
  flow?.releaseReplacement?.resolve();
  flow?.releaseInterlude?.resolve();
  flow?.releaseDraft?.resolve();
  flow?.releaseGoalFinal?.resolve();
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
