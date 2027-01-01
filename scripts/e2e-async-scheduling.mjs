// Real Desktop E2E for current async scheduling: cross-turn automatic subagent
// delivery + acknowledgement, Stop all suppression and 40 consecutive report
// batches from one prompt. Runs against the built
// Desktop with an isolated profile, local deterministic provider, real Rust
// Host and real agent sidecar. No user credentials or profile are used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { createReportSeries } from "./e2e/async-scheduling-series.mjs";
import { createRetryScenario } from "./e2e/async-scheduling-retry.mjs";
import { createMixedScenario } from "./e2e/async-scheduling-mixed.mjs";
import { shellScenario } from "./e2e/async-scheduling-shell.mjs";
import { createInterruptionScenario } from "./e2e/async-scheduling-interrupt.mjs";
import { outputPressureScenario } from "./e2e/async-scheduling-output.mjs";

const root = repositoryRoot();
const keep = process.argv.includes("--keep");
const scratch = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-async-scheduling-"));
const workspace = join(scratch, "workspace");
const home = join(scratch, "home");
const shotDir = process.env.PI_ASYNC_SCHEDULING_SCREENSHOT_DIR;
await mkdir(workspace, { recursive: true });
await mkdir(home, { recursive: true });
if (shotDir) await mkdir(shotDir, { recursive: true });

let sequence = 0;
const requests = [];
const workers = new Map();
const stopWorkers = new Map();
const abortedWorkers = new Set();
const continuationRequests = [];
const queuedRequests = [];
let statusRequests = 0;
const unexpectedRequests = [];
const series = createReportSeries();
const mixed = createMixedScenario();
const breaker = shellScenario(false);
const resident = shellScenario(true);
const interruption = createInterruptionScenario();
const retry = createRetryScenario();
const pressure = process.argv.includes("--output-pressure") ? outputPressureScenario() : undefined;
let fixtureError;
const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };

const server = createServer(async (req, res) => {
  if (fixtureError) return res.writeHead(500).end();
  if (req.method === "GET" && req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "deepseek-flash", object: "model" }] }));
    return;
  }
  let body;
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (fixtureError) return res.writeHead(500).end();
    body = JSON.parse(raw);
    requests.push(body);
    if (requests.length > 4) requests.shift();
    const lastUser = JSON.stringify(
      body.messages.filter((message) => message.role === "user").at(-1)?.content ?? "",
    );
    const delta = (value, finish = null) =>
      res.write(
        `data: ${JSON.stringify({
          id: `fixture-${++sequence}`,
          object: "chat.completion.chunk",
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta: value, finish_reason: finish }],
          ...(finish ? { usage } : {}),
        })}\n\n`,
      );
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (reply, finish) => {
      delta({ role: "assistant", ...reply });
      delta({}, finish ?? (reply.tool_calls ? "tool_calls" : "stop"));
      res.end("data: [DONE]\n\n");
    };
    if (pressure?.respond(body.messages, send)) return;
    if ([breaker, resident, interruption, retry, series, mixed].some(scenario => scenario.respond(body.messages, send))) return;
    if (lastUser.includes("Fixture queued follow-up")) {
      assert.ok(body.messages.some(message => message.role === "assistant" &&
        JSON.stringify(message.content).includes("Both background delegate reports received.")), "FIFO must see the delivered answer");
      queuedRequests.push(lastUser);
      send({ content: "Follow-up consumed the final answer." });
      return;
    }

    const stopLabel = lastUser.includes("Fixture stop worker A")
      ? "stop-A"
      : lastUser.includes("Fixture stop worker B")
        ? "stop-B"
        : null;
    if (stopLabel) {
      stopWorkers.set(stopLabel, res);
      res.on("close", () => {
        if (!res.writableEnded) abortedWorkers.add(stopLabel);
        if (stopWorkers.get(stopLabel) === res) stopWorkers.delete(stopLabel);
      });
      delta({ role: "assistant", content: `Partial output from ${stopLabel}.` });
      return;
    }
    const workerLabel = lastUser.includes("Fixture worker A")
      ? "A"
      : lastUser.includes("Fixture worker B")
        ? "B"
        : null;
    if (workerLabel) {
      workers.set(workerLabel, res);
      res.on("close", () => {
        if (workers.get(workerLabel) === res) workers.delete(workerLabel);
      });
      delta({ role: "assistant", content: `Partial output from worker ${workerLabel}.` });
      return;
    }

    const stopReports = body.messages.some(
      (message) =>
        message.role === "tool" && String(message.content).includes("Fixture stop worker"),
    );
    if (stopReports) {
      unexpectedRequests.push(body);
      delta({ role: "assistant", content: "Unexpected Stop all continuation." });
      delta({}, "stop");
      res.end("data: [DONE]\n\n");
      return;
    }
    const lastMessage = body.messages.at(-1);
    const lastToolText =
      lastMessage?.role === "tool" ? String(lastMessage.content ?? "") : "";
    const deliveredReports =
      lastToolText.includes("Fixture worker A report alpha.") &&
      lastToolText.includes("Fixture worker B report beta.");
    if (deliveredReports) {
      continuationRequests.push(body);
      delta({
        role: "assistant",
        content:
          continuationRequests.length === 1
            ? "Both background delegate reports received."
            : "Duplicate continuation received.",
      });
      delta({}, "stop");
      res.end("data: [DONE]\n\n");
      return;
    }

    const startStop = lastUser.includes("Launch two background delegates for Stop all");
    const startDelivery = lastUser.includes("Launch two background delegates and integrate their reports");
    const lastUserIndex = body.messages.findLastIndex((message) => message.role === "user");
    const taskCallsThisTurn = body.messages
      .slice(lastUserIndex + 1)
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.tool_calls ?? [])
      .filter((call) => call.function?.name === "Task");
    if (startStop || startDelivery) {
      if (taskCallsThisTurn.length === 0) {
        const calls = startStop
          ? [
              { id: "task_stop_a", label: "Fixture stop worker A", description: "Stop worker A" },
              { id: "task_stop_b", label: "Fixture stop worker B", description: "Stop worker B" },
            ]
          : [
              { id: "task_a", label: "Fixture worker A", description: "Worker A" },
              { id: "task_b", label: "Fixture worker B", description: "Worker B" },
            ];
        delta({
          role: "assistant",
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: {
              name: "Task",
              arguments: JSON.stringify({
                agent: "explorer",
                task: call.label,
                description: call.description,
              }),
            },
          })),
        });
        delta({}, "tool_calls");
      } else if (startDelivery && ++statusRequests <= 2) {
        delta({
          role: "assistant",
          tool_calls: [{ index: 0, id: `status_${statusRequests}`, type: "function",
            function: { name: "TaskList", arguments: "{}" } }],
        });
        delta({}, "tool_calls");
      } else {
        delta({
          role: "assistant",
          content: startStop
            ? "Stop-all delegates launched; parent turn ends."
            : "Unexpected request after repeated TaskList.",
        });
        delta({}, "stop");
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    unexpectedRequests.push(body);
    delta({ role: "assistant", content: "Unexpected fixture request." });
    delta({}, "stop");
    res.end("data: [DONE]\n\n");
  } catch (error) {
    fixtureError ??= error;
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

async function freePorts(count) {
  const probes = Array.from({ length: count }, () => createNetServer());
  try {
    await Promise.all(
      probes.map((probe) => new Promise((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", resolve);
      })),
    );
    return probes.map((probe) => probe.address().port);
  } finally {
    await Promise.all(
      probes.map((probe) =>
        probe.listening ? new Promise((resolve) => probe.close(resolve)) : Promise.resolve(),
      ),
    );
  }
}
async function until(check, message, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    if (fixtureError) throw fixtureError;
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${message}${lastError ? ` (${lastError.message})` : ""}`);
}
async function terminateChildTree(processHandle) {
  if (!processHandle || processHandle.exitCode !== null) return;
  const exited = new Promise((resolve) => processHandle.once("exit", resolve));
  const signal = (name) => {
    try {
      if (process.platform === "win32") processHandle.kill(name);
      else process.kill(-processHandle.pid, name);
    } catch {
      processHandle.kill(name);
    }
  };
  signal("SIGTERM");
  const timeout = setTimeout(() => {
    if (processHandle.exitCode === null) signal("SIGKILL");
  }, 5_000);
  await exited;
  clearTimeout(timeout);
}
async function releaseWorker(label, report) {
  const res = workers.get(label);
  assert.ok(res, `worker ${label} stream must be open`);
  workers.delete(label);
  res.write(
    `data: ${JSON.stringify({
      id: `fixture-${++sequence}`,
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-flash",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: `\n${report}` },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: `fixture-${++sequence}`,
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-flash",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

async function connect(port, type) {
  const target = await until(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!response.ok) throw new Error(`HTTP ${response.status} from CDP /json/list`);
    const list = await response.json();
    if (!Array.isArray(list)) throw new Error("CDP /json/list returned a non-array payload");
    const matches = list.filter(
      (entry) =>
        entry.type === type &&
        (type !== "page" ||
          (typeof entry.url === "string" &&
            entry.url.includes("/out/renderer/index.html") && !entry.url.includes("surface="))),
    );
    if (matches.length) return matches[0];
    const summary = list.map((entry) => {
      let urlPath = "";
      try {
        const url = new URL(entry.url);
        urlPath = `${url.origin}${url.pathname}`;
      } catch {}
      return { type: String(entry.type ?? "").slice(0, 32), url: urlPath.slice(0, 160) };
    });
    throw new Error(`no matching ${type} target; targets=${JSON.stringify(summary)}`);
  }, `CDP ${type}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
  const pending = new Map();
  ws.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(String(data));
    if (packet.id && pending.has(packet.id)) {
      const { resolve, reject, timer } = pending.get(packet.id);
      clearTimeout(timer);
      pending.delete(packet.id);
      packet.error ? reject(new Error(JSON.stringify(packet.error))) : resolve(packet.result);
    }
  });
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 30_000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  // Windows can occlude the test window mid-run. Chromium then skips layout
  // for content-visibility rows and reports empty innerText for their answers.
  if (type === "page" && process.platform === "win32") {
    await call("Emulation.setFocusEmulationEnabled", { enabled: true });
  }
  return {
    ws,
    call,
    evaluate: async (expression) => {
      const result = await call("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    },
  };
}

const ports = await freePorts(2);
const systemEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|SystemDrive|TEMP|TMP|TMPDIR|LANG|LC_.*|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|SESSIONNAME|USERNAME|USERDOMAIN|HOMEDRIVE|HOMEPATH|ProgramFiles|ProgramFiles\(x86\)|ProgramData|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(
      key,
    ),
  ),
);
const env = {
  ...systemEnv,
  HOME: home,
  USERPROFILE: home,
  PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
  PI_DESKTOP_AGENTS_DIR: join(home, ".agents"),
  PI_DESKTOP_DATA_DIR: join(scratch, "data"),
  PI_DESKTOP_HOST_BIN: resolveHostBinary(),
  PI_DESKTOP_PLAN_UI_PROBE: "1",
  PI_DESKTOP_TEST_API_KEY: "local-fixture",
  PI_DESKTOP_TEST_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
  PI_DESKTOP_TEST_MODEL: "deepseek-flash",
  PI_DESKTOP_START_MAXIMIZED: "0",
  ELECTRON_RENDERER_URL: "",
};
if (process.platform === "win32") {
  env.APPDATA = join(scratch, "roaming");
  env.LOCALAPPDATA = join(scratch, "local");
}
delete env.ELECTRON_RUN_AS_NODE;

let output = "";
function launch() {
  const processHandle = spawn(
    resolveElectronBinary(root).electronBinary,
    [
      `--remote-debugging-port=${ports[0]}`,
      `--inspect=${ports[1]}`,
      `--user-data-dir=${join(scratch, "profile")}`,
      ".",
    ],
    {
      cwd: join(root, "apps/desktop"),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  for (const stream of [processHandle.stdout, processHandle.stderr]) {
    stream.on("data", chunk => { output = (output + chunk).slice(-16000); });
  }
  return processHandle;
}

let child = launch();
let main;
let page;

// The automation API mounts before bootstrap opens the initial draft. Selecting
// a session behind the splash can let that navigation clear the restored pane.
const shellReady = `!!window.__PI_DESKTOP__ && !!document.querySelector('.app-shell:not(.app-shell-boot):not(.is-booting)')`;

async function restart() {
  main.ws.close();
  page.ws.close();
  await terminateChildTree(child);
  child = launch();
  main = await connect(ports[1], "node");
  page = await connect(ports[0], "page");
  await until(() => page.evaluate(shellReady), "restart with the same isolated profile");
}

async function runDesktop() {
  main = await connect(ports[1], "node");
  page = await connect(ports[0], "page");
  await page.call("Runtime.enable", {});
  await until(() => page.evaluate("!!window.piDesktop"), "preload startup");
  await until(() => page.evaluate(shellReady), "renderer startup");
  await until(
    () => main.evaluate("typeof globalThis.__PI_DESKTOP_PLAN_UI_PROBE === 'function'"),
    "main probe startup",
  );
  const setup = await main.evaluate(
    `globalThis.__PI_DESKTOP_PLAN_UI_PROBE({operation:'liveSetup',workspace:${JSON.stringify(workspace)}})`,
  );
  assert.equal(setup.ok, true, JSON.stringify(setup));
  const invoke = (key, ...input) =>
    page.evaluate(
      `piDesktop.invoke(piDesktop.channels.invoke[${JSON.stringify(key)}],...${JSON.stringify(input)})`,
    );
  assert.ok((await invoke("mcpList", { projectPath: workspace })).ok);
  assert.equal((await invoke("mcpList", { projectPath: workspace })).data.servers.length, 0);
  assert.equal((await invoke("subagentList")).data.subagents.length, 0);
  await page.evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");
  assert.equal(
    (
      await invoke("providersUpdate", {
        id: setup.providerId,
        models: [
          {
            id: setup.modelId,
            contextWindow: 128000,
            maxTokens: 8192,
            thinkingLevels: ["off", "medium"],
            defaultThinkingLevel: "medium",
          },
        ],
      })
    ).ok,
    true,
  );
  assert.equal(
    (
      await invoke("sessionConfigure", setup.sessionId, {
        mode: "agent",
        providerId: setup.providerId,
        modelId: setup.modelId,
        thinkingLevel: "medium",
      })
    ).ok,
    true,
  );
  await page.evaluate(
    `window.__PI_DESKTOP__.refreshProviders().then(() => window.__PI_DESKTOP__.selectSession(${JSON.stringify(setup.sessionId)}))`,
  );
  const sessionId = setup.sessionId;
  const completions = async (id) => (await invoke("notificationList", {})).data.notifications
    .filter(item => item.sessionId === id && item.kind === "task.completed");
  const status = async () => (await invoke("agentGetStatus", sessionId)).data.status;
  const subagentSnapshot = async () => (await invoke("subagentsList", sessionId)).data;
  const sessionDetail = async () => (await invoke("sessionGet", { id: sessionId })).data.session;

  if (pressure) {
    await pressure.run({ invoke, page, until, workspace, setup, restart });
    if (fixtureError) throw fixtureError;
    assert.equal(unexpectedRequests.length, 0);
    return;
  }

  assert.equal(
    (
      await invoke("agentPrompt", {
        sessionId,
        content: "Launch two background delegates and integrate their reports.",
      })
    ).ok,
    true,
  );
  await until(async () => workers.size === 2 && statusRequests >= 2 && (await status())?.isRunning === false,
    "parent turn ended with two running delegates");
  // isRunning can flip false before persistenceOutbox finishes appending the tool rows,
  // so wait until both observations are visible. If extra model requests surface while
  // waiting, return the current rows so the assertion below can fail promptly.
  const checks = await until(async () => {
    const rows = (await sessionDetail()).messages.filter(message => message.role === "tool" && message.toolName === "TaskList");
    return rows.length >= 2 || statusRequests > 2 ? rows : null;
  }, "retain both observations before handing off");
  assert.equal(statusRequests, 2, "repeated TaskList must yield before another model request");
  assert.equal(checks.length, 2, "retain both observations before handing off");
  assert.deepEqual(checks.map(row => row.toolCallId), ["status_1", "status_2"], "TaskList observations keep identity and order");
  assert.match(String(checks[0].content), /do not poll/i);
  const beforeDelivery = await subagentSnapshot();
  assert.equal(beforeDelivery.pendingDeliveryCount, 0);
  assert.equal(
    beforeDelivery.subagents.filter((item) => item.status === "running").length,
    2,
  );
  if (shotDir) {
    await until(
      () => page.evaluate(`!!document.querySelector('[data-testid="task-dock"]')`),
      "TaskDock mounted",
    );
    // Capture the expanded dock so reviewers see the live rows and controls.
    await page.evaluate(`(() => {
      const main = document.querySelector('[data-testid="task-dock"] .dock-header-main');
      if (main?.getAttribute('aria-expanded') === 'false') main.click();
      return true;
    })()`);
    await until(
      () =>
        page.evaluate(
          `document.querySelectorAll('.dock-panel:not([hidden]) .dock-subagent-row').length === 2`,
        ),
      "two dock subagent rows",
    );
    const shot = await page.call("Page.captureScreenshot", { format: "png" });
    await writeFile(
      join(shotDir, "async-scheduling-taskdock-running.png"),
      Buffer.from(shot.data, "base64"),
    );
  }

  const sessionsWhileWaiting = await invoke("sessionList", {});
  assert.ok(sessionsWhileWaiting.data.runningSessionIds.includes(sessionId), "reload must retain request activity");
  assert.deepEqual(sessionsWhileWaiting.data.requestTurnIds[sessionId], [checks[0].turnId]);
  assert.equal((await completions(sessionId)).length, 0, "waiting for workers is not success");
  const queued = await invoke("agentQueuePush", { sessionId, content: "Fixture queued follow-up" });
  assert.equal(queued.data.position, 1, "ordinary input waits even though the foreground is idle");
  assert.equal(queuedRequests.length, 0);
  await Promise.all([
    releaseWorker("A", "Fixture worker A report alpha."),
    releaseWorker("B", "Fixture worker B report beta."),
  ]);
  await until(async () => {
    const detail = await sessionDetail();
    return (
      continuationRequests.length === 1 &&
      detail.messages.some(
        (message) =>
          message.role === "assistant" &&
          String(message.content ?? "").includes("Both background delegate reports received."),
      ) &&
      (await status())?.isRunning === false
    );
  }, "single batched continuation turn persisted");
  await until(async () => {
    const snapshot = await subagentSnapshot();
    return (
      snapshot.pendingDeliveryCount === 0 &&
      snapshot.subagents.length === 2 &&
      snapshot.subagents.every((item) => item.status === "completed")
    );
  }, "automatic delivery acknowledged through sidecar dispatch");
  const afterDelivery = await sessionDetail();
  const reportRows = afterDelivery.messages.filter(
    (message) => message.role === "tool" && message.toolName === "TaskReport",
  );
  assert.ok(reportRows.length >= 1, "TaskReport batch tool row must persist");
  const reportText = JSON.stringify(reportRows);
  assert.match(reportText, /Fixture worker A report alpha\./);
  assert.match(reportText, /Fixture worker B report beta\./);
  await until(async () => queuedRequests.length === 1 && (await sessionDetail()).messages.some(message =>
    message.content === "Follow-up consumed the final answer."), "queued request reads the integrated result");
  await until(() => page.evaluate(`document.querySelectorAll('.message-row.assistant-turn').length === 2`),
    "one execution group per request, not per turn");
  assert.equal((await invoke("agentQueueList", { sessionId })).data.entries.length, 0);
  assert.equal(queuedRequests.length, 1);
  await until(async () => (await completions(sessionId)).length === 1, "only the end of the queue announces success");
  const completedRows = (await sessionDetail()).messages;
  const queuedAnswer = completedRows.find(message => message.content === "Follow-up consumed the final answer.");
  assert.equal((await completions(sessionId))[0].turnId, queuedAnswer.turnId);
  assert.equal(reportRows[0].toolResult.details.requestId, checks[0].turnId);
  assert.equal(continuationRequests.length, 1, "duplicate automatic continuation must not run");
  assert.equal(unexpectedRequests.length, 0, JSON.stringify(unexpectedRequests.slice(0, 1)));
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal(continuationRequests.length, 1, "no duplicate continuation after acknowledgement");
  assert.equal(unexpectedRequests.length, 0);
  console.log(
    "PASS cross-turn automatic subagent delivery, buffered TaskReport persistence and sidecar acknowledgement",
  );

  assert.equal(
    (
      await invoke("agentPrompt", {
        sessionId,
        content: "Launch two background delegates for Stop all.",
      })
    ).ok,
    true,
  );
  await until(async () => {
    const detail = await sessionDetail();
    const hasFinal = detail.messages.some(
      (message) =>
        message.role === "assistant" &&
        String(message.content ?? "").includes("Stop-all delegates launched; parent turn ends."),
    );
    return hasFinal && stopWorkers.size === 2 && (await status())?.isRunning === false;
  }, "Stop all parent turn ended with two running delegates");
  const beforeStopAll = await subagentSnapshot();
  const stopUsage = (await sessionDetail()).messages.filter(row => row.role === "assistant" && row.usage && !row.parentToolCallId);
  assert.ok(stopUsage.length > 0 && stopUsage.at(-1).usage.outputTokens === 2);
  assert.equal(beforeStopAll.pendingDeliveryCount, 0);
  assert.equal(
    beforeStopAll.subagents.filter((item) => item.status === "running").length,
    2,
  );
  await until(
    () => page.evaluate(`!!document.querySelector('.composer-stop-all-btn')`),
    "Composer Stop all button",
  );
  if (shotDir) {
    const shot = await page.call("Page.captureScreenshot", { format: "png" });
    await writeFile(
      join(shotDir, "async-scheduling-before-stop-all.png"),
      Buffer.from(shot.data, "base64"),
    );
  }
  await page.evaluate(
    `document.querySelector('.composer-stop-all-btn').click()`,
  );
  await until(
    async () =>
      abortedWorkers.has("stop-A") &&
      abortedWorkers.has("stop-B") &&
      stopWorkers.size === 0 &&
      (await status())?.isRunning === false,
    "Stop all aborted delegates and released the session",
  );
  await until(async () => {
    const snapshot = await subagentSnapshot();
    return (
      snapshot.pendingDeliveryCount === 0 &&
      snapshot.subagents.every((item) => item.status !== "running")
    );
  }, "Stop all suppressed pending deliveries");
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal(continuationRequests.length, 1, "Stop all must not auto-deliver reports");
  assert.equal(unexpectedRequests.length, 0, "Stop all deliveries must stay suppressed");
  const afterStopAll = await sessionDetail();
  assert.equal((await completions(sessionId)).length, 1, "Stop All cannot create another success");
  assert.deepEqual(afterStopAll.messages.filter(row => row.role === "assistant" && row.usage && !row.parentToolCallId).map(row => row.usage),
    stopUsage.map(row => row.usage));
  assert.equal(
    afterStopAll.messages.some(
      (message) => message.role === "tool" && String(message.content).includes("Fixture stop worker"),
    ),
    false,
    "no TaskReport may persist for Stop all delegated work",
  );
  console.log(
    "PASS Stop all aborts delegates, suppresses pending deliveries and keeps automatic continuation off",
  );

  const retrySession = await invoke("sessionCreate", {
    title: "Retry a truncated explorer", mode: "agent", projectPath: workspace,
    providerId: setup.providerId, modelId: setup.modelId, thinkingLevel: "medium",
  });
  assert.equal(retrySession.ok, true);
  const retryId = retrySession.data.session.id;
  await page.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(retryId)})`);
  await retry.run({ invoke, page, sessionId: retryId, until });
  console.log("PASS four partial reports, retry once via composer, decline next retry without a fifth worker");
  await resident.run({ invoke, page, until, completions, workspace, setup });
  console.log("PASS resident daemon permits FIFO and normal exit adds no billed turn");
  await breaker.run({ invoke, page, until, completions, workspace, setup });
  console.log("PASS repeated shell failure trips the breaker without success or FIFO starvation");
  await mixed.run({ invoke, page, until, completions, workspace, setup });
  console.log("PASS mixed Bash and three separate TaskReport batches hold FIFO through the final answer");
  await interruption.run({ invoke, page, until, completions, workspace, setup });
  console.log("PASS turn-only abort, removal, promotion, single worker stop and original answer keep separate usage");

  const created = await invoke("sessionCreate", {
    title: "Consecutive explorer batches",
    mode: "agent",
    projectPath: workspace,
    providerId: setup.providerId,
    modelId: setup.modelId,
    thinkingLevel: "medium",
  });
  assert.equal(created.ok, true);
  const seriesId = created.data.session.id;
  await page.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(seriesId)})`);
  await series.run({ invoke, sessionId: seriesId, until });
  await until(async () => !(await invoke("sessionList", {})).data.runningSessionIds.includes(seriesId), "request drained");
  assert.equal((await completions(seriesId)).length, 1, "forty batches produce one success");
  const seriesRows = (await invoke("sessionGet", { id: seriesId })).data.session.messages;
  const seriesReports = seriesRows.filter(message => message.toolName === "TaskReport");
  assert.equal(seriesReports.length, 40);
  assert.equal(new Set(seriesReports.map(message => message.toolResult.details.requestId)).size, 1);
  assert.equal(seriesReports.at(-1).toolResult.details.requestId, seriesRows.find(message => message.toolName === "Task").turnId);
  const pane = `document.querySelector('[data-session-pane="${seriesId}"][data-visible="true"]')`;
  const verifyUsage = async rows => {
    const parent = rows.filter(row => row.role === "assistant" && !row.parentToolCallId && !row.nestedParentToolCallId && row.usage);
    const ledger = new Map(parent.flatMap(row => row.usage.operations ?? [row.usage]).map(operation => [operation.operationId, operation]));
    assert.equal(parent.length, 81, "forty tool-call replies, forty launch replies and the final synthesis");
    assert.ok(!ledger.has(undefined));
    assert.equal(ledger.size, 81);
    const tokens = [...ledger.values()].reduce((sum, record) => sum + record.totalTokens, 0);
    assert.equal(tokens, ledger.size * usage.total_tokens);
    await until(async () => {
      const totals = await page.evaluate(`Array.from(${pane}.querySelectorAll('.message-row.assistant-turn > .message-col .turn-usage-total'), node => node.textContent)`);
      assert.deepEqual(totals, [String(tokens)], "one request capsule must agree with the physical usage ledger");
      return true;
    }, "hydrate the full request across bounded history pages");
    return tokens;
  };
  await until(() => page.evaluate(`${pane}?.querySelectorAll('.message-row.assistant-turn').length === 1 &&
    ${pane}.querySelectorAll('.turn-process').length === 1`), "one disclosure for all forty stages");
  const toggle = `${pane}.querySelector('.turn-process > .tool-activity-header')`;
  const tokens = await verifyUsage(seriesRows);
  for (const expanded of [true, false]) {
    await page.evaluate(`${toggle}.click()`);
    await until(() => page.evaluate(`${toggle}.getAttribute('aria-expanded') === '${expanded}'`), "toggle the entire request");
    await until(() => page.evaluate(`Array.from(${pane}.querySelectorAll('.assistant-turn-fragment')).some(answer =>
      !answer.closest('.turn-process') && answer.checkVisibility() && answer.innerText.includes('40 batches, 41 findings'))`),
      "the final answer stays visible outside the process disclosure");
  }
  const beforeReload = await page.evaluate("performance.timeOrigin");
  await page.call("Page.reload", { ignoreCache: true });
  await until(() => page.evaluate(`performance.timeOrigin !== ${beforeReload} && ${shellReady}`), "renderer reload");
  await page.evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");
  await page.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(seriesId)})`);
  await until(() => page.evaluate(`${pane}?.querySelectorAll('.assistant-turn').length === 1 &&
    ${pane}.querySelectorAll('.turn-process').length === 1 && ${pane}.innerText.includes('40 batches, 41 findings')`), "restore one request after reload");
  assert.equal((await completions(seriesId)).length, 1);
  assert.equal(await verifyUsage((await invoke("sessionGet", { id: seriesId })).data.session.messages), tokens);
  await interruption.prepareRestart({ invoke, until, workspace, setup });
  await restart();
  const restored = (await invoke("sessionGet", { id: seriesId })).data.session.messages;
  assert.deepEqual(restored.map(row => [row.id, row.turnId]), seriesRows.map(row => [row.id, row.turnId]));
  await page.evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");
  await page.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(seriesId)})`);
  await until(async () => {
    const state = await page.evaluate(`({groups:${pane}?.querySelectorAll('.message-row.assistant-turn').length,
      answered:${pane}?.innerText.includes('40 batches, 41 findings'), active:document.querySelector('[data-session-pane][data-visible="true"]')?.dataset.sessionPane})`);
    assert.equal(state.active, seriesId);
    assert.equal(state.groups, 1);
    assert.equal(state.answered, true);
    return true;
  }, "restore the grouped answer after restarting all processes");
  assert.equal(await verifyUsage((await invoke("sessionGet", { id: seriesId })).data.session.messages), tokens);
  assert.equal((await completions(seriesId)).length, 1);
  assert.ok(!(await invoke("sessionList", {})).data.runningSessionIds.includes(seriesId));
  console.log(`PASS reload and full restart preserve one notification and ${tokens} request tokens`);
  await interruption.verifyRestart({ invoke, until });
  console.log("PASS restart holds the durable queue for controller attach and delivers once");
  assert.equal(queuedRequests.length, 1);
  if (fixtureError) throw fixtureError;
  assert.equal(unexpectedRequests.length, 0, "no unexpected requests during automatic delivery");
  assert.equal(continuationRequests.length, 1, "no late continuation in the Stop all session");
  console.log("PASS one prompt, 40 automatic TaskReport batches (two successes in #9), 41 unique findings in model inputs, history and final summary");
}

try {
  await runDesktop();
} catch (error) {
  const fixtureState = JSON.stringify({
    stopWorkers: [...stopWorkers.keys()],
    abortedWorkers: [...abortedWorkers],
    continuationRequests: continuationRequests.length,
    unexpectedRequests: unexpectedRequests.length,
    requests: requests.slice(-4).map((req) => ({
      lastUser: req.messages.filter((message) => message.role === "user").at(-1)?.content,
      tail: req.messages.slice(-4).map((message) => ({
        role: message.role,
        name: message.name ?? message.toolName,
        calls: message.tool_calls?.map((call) => call.function?.name),
        content: String(message.content ?? "").slice(0, 160),
      })),
    })),
  });
  throw new Error(
    `${error instanceof Error ? error.stack || error.message : String(error)}\n--- Fixture state ---\n${fixtureState}\n--- Electron output (tail) ---\n${output.slice(-4000)}`,
  );
} finally {
  main?.ws.close();
  page?.ws.close();
  await terminateChildTree(child);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  if (!keep) await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  else console.log(`KEPT ${scratch}`);
}
