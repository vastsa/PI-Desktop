// Real Desktop E2E for automatic Bash and subagent delivery, acknowledgement,
// Stop all suppression, and recovery from the continuation budget limit.
// Uses built Desktop, real Host and sidecar, an isolated profile and a local
// deterministic provider. No user credentials or profile are used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";

const root = repositoryRoot();
const keep = process.argv.includes("--keep");
const scratch = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-async-scheduling-"));
const workspace = join(scratch, "workspace");
const home = join(scratch, "home");
const shotDir = process.env.PI_ASYNC_SCHEDULING_SCREENSHOT_DIR;
await mkdir(workspace, { recursive: true });
await mkdir(home, { recursive: true });
if (shotDir) await mkdir(shotDir, { recursive: true });
await writeFile(join(workspace, "budget-job.cjs"), `
  const { existsSync } = require("node:fs");
  const step = Number(process.argv[2]);
  const timer = setInterval(() => {
    if (!existsSync("release-bash-" + step)) return;
    clearInterval(timer);
    console.log("Fixture Bash result " + step + ".");
    process.exitCode = step;
  }, 50);
`);

let sequence = 0;
const requests = [];
const workers = new Map();
const stopWorkers = new Map();
const abortedWorkers = new Set();
const continuationRequests = [];
let statusRequests = 0;
const unexpectedRequests = [];
const budgetReports = new Map();
const budgetOnly = process.argv.includes("--budget-only");
const bashResults = [];

const server = createServer(async (req, res) => {
  let body;
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    body = JSON.parse(raw);
    requests.push(body);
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
        })}\n\n`,
      );
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });

    const budgetWorker = lastUser.match(/Fixture budget worker (resume|stop|raised) (\d+)/);
    if (budgetWorker) {
      const [, scenario, step] = budgetWorker;
      const label = `${scenario}-${step}`;
      workers.set(label, res);
      res.on("close", () => { if (workers.get(label) === res) workers.delete(label); });
      delta({ role: "assistant", content: "Waiting for the fixture to release this worker." });
      return;
    }
    const budgetPrompt = lastUser.match(/Fixture background budget case (resume|stop|raised)/);
    if (budgetPrompt) {
      const scenario = budgetPrompt[1];
      const last = body.messages.at(-1);
      const reports = last?.role === "tool" && last.tool_call_id?.startsWith("subagent-completion-")
        ? [...String(last.content).matchAll(new RegExp(`Fixture budget report ${scenario}-(\\d+)`, "g"))]
          .map((report) => Number(report[1]))
        : [];
      const launch = (...steps) => {
        delta({ role: "assistant", tool_calls: steps.map((step, index) => ({ index, id: `budget_${scenario}_${step}`, type: "function", function: {
          name: "Task", arguments: JSON.stringify({ agent: "explorer", task: `Fixture budget worker ${scenario} ${step}`, description: `Budget worker ${step}` }),
        } })) });
        delta({}, "tool_calls");
      };
      if (reports.length) {
        budgetReports.get(scenario).push(reports);
        const step = Math.max(...reports);
        if (step === 8 && scenario === "resume") launch(9, 10);
        else if (step < 9) launch(step + 1);
        else {
          delta({ role: "assistant", content: `Final budget report: ${scenario}.` });
          delta({}, "stop");
        }
      } else if (last?.role === "user") {
        launch(1);
      } else {
        delta({ role: "assistant", content: "Budget worker launched; parent turn ends." });
        delta({}, "stop");
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    if (lastUser.includes("Fixture Bash continuation budget")) {
      const last = body.messages.at(-1);
      const result = last?.role === "tool" && last.tool_call_id?.startsWith("background-completion-")
        ? String(last.content).match(/Fixture Bash result (\d+)\./)
        : null;
      if (result) bashResults.push(Number(result[1]));
      const step = result ? Number(result[1]) + 1 : 1;
      if (last?.role === "user" || (result && step <= 9)) {
        delta({ role: "assistant", tool_calls: [{ index: 0, id: `budget_bash_${step}`, type: "function", function: {
          name: "Bash", arguments: JSON.stringify({ command: `node budget-job.cjs ${step}`, runInBackground: true }),
        } }] });
        delta({}, "tool_calls");
      } else {
        delta({ role: "assistant", content: result ? "Final Bash budget report." : "Bash job launched; parent turn ends." });
        delta({}, "stop");
      }
      res.end("data: [DONE]\n\n");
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
    res.writeHead(500, { "content-type": "text/plain" }).end(String(error));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

async function freePort() {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
async function until(check, message, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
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
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

async function connect(port, type) {
  const target = await until(async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find(
        (entry) =>
          entry.type === type &&
          (type !== "page" ||
            (entry.url.includes("/out/renderer/index.html") && !entry.url.includes("surface="))),
      );
    } catch {
      return null;
    }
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

const ports = [await freePort(), await freePort()];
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
const child = spawn(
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
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (chunk) => {
    output += chunk;
  });
}

let main;
let page;
try {
  main = await connect(ports[1], "node");
  page = await connect(ports[0], "page");
  await page.call("Runtime.enable", {});
  await until(() => page.evaluate("!!window.piDesktop"), "preload startup");
  await until(() => page.evaluate("!!window.__PI_DESKTOP__"), "renderer startup");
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
  const status = async () => (await invoke("agentGetStatus", sessionId)).data.status;
  const subagentSnapshot = async () => (await invoke("subagentsList", sessionId)).data;
  const sessionDetail = async () => (await invoke("sessionGet", { id: sessionId })).data.session;

  if (!budgetOnly) {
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
  assert.equal(statusRequests, 2, "repeated TaskList must yield before another model request");
  const checks = (await sessionDetail()).messages.filter(message => message.role === "tool" && message.toolName === "TaskList");
  assert.equal(checks.length, 2, "retain both observations before handing off");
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

  await releaseWorker("A", "Fixture worker A report alpha.");
  await new Promise((resolve) => setTimeout(resolve, 80));
  await releaseWorker("B", "Fixture worker B report beta.");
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
  }

  const pause = '[data-testid="background-continuation-pause"]';
  const pauseVisible = () => page.evaluate(`!!document.querySelector(${JSON.stringify(pause)})`);
  const currentPause = async () => (await invoke("backgroundContinuationStatus", { sessionId })).data.paused;
  const visiblePauseButton = (index) => page.evaluate(`(() => {
    const button = document.querySelectorAll(${JSON.stringify(`${pause} button`)})[${index}];
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  const finalReport = (scenario) => until(async () => (await sessionDetail()).messages.some((message) =>
    message.role === "assistant" && String(message.content).includes(`Final budget report: ${scenario}.`)),
  `${scenario}: final report persisted`);

  async function runBashBudget() {
    if (process.platform === "win32") assert.ok((await invoke("settingsSet", { defaultCommandShell: "cmd" })).ok);
    const jobs = async () => (await invoke("backgroundTasksList")).data.tasks.filter((task) => task.sessionId === sessionId);
    const usersBefore = (await sessionDetail()).messages.filter((message) => message.role === "user").length;
    assert.ok((await invoke("sessionConfigure", sessionId, { mode: "agent", permissionMode: "auto" })).ok);
    assert.ok((await invoke("agentPrompt", { sessionId, content: "Fixture Bash continuation budget" })).ok);
    const seen = new Set();
    let lastJob;
    for (let step = 1; step <= 9; step++) {
      lastJob = await until(async () => (await status())?.isRunning === false &&
        (await jobs()).find((task) => task.state === "running" && !seen.has(task.id)),
      `Bash ${step}: job is running after the parent turn ends`);
      seen.add(lastJob.id);
      await writeFile(join(workspace, `release-bash-${step}`), "ready");
    }
    await until(async () => await currentPause() && await pauseVisible(), "ninth Bash result pauses in Composer");
    assert.deepEqual(bashResults, [1, 2, 3, 4, 5, 6, 7, 8]);
    const retained = (await jobs()).find((task) => task.id === lastJob.id);
    assert.equal(retained?.continuation, "pending", "the ninth Bash result remains pending in Host");
    if (shotDir) {
      const shot = await page.call("Page.captureScreenshot", { format: "png" });
      await writeFile(join(shotDir, "continuation-budget-after.png"), Buffer.from(shot.data, "base64"));
    }
    await until(() => visiblePauseButton(0), "click Continue for the paused Bash result");
    await until(async () => (await sessionDetail()).messages.some((message) =>
      message.role === "assistant" && String(message.content).includes("Final Bash budget report.")) &&
      !(await currentPause()) && !(await pauseVisible()) && (await status())?.isRunning === false &&
      !(await jobs()).some((task) => task.id === lastJob.id && task.continuation === "pending"),
    "Bash result acknowledged and final report persisted");
    const { messages } = await sessionDetail();
    assert.equal(messages.filter((message) => message.role === "user").length, usersBefore + 1);
    const outputRows = messages.filter((message) => message.role === "tool" && message.toolName === "BashOutput" &&
      message.toolCallId === `background-completion-${lastJob.id}`);
    assert.equal(outputRows.length, 1, "the same Bash job is persisted exactly once");
    assert.match(JSON.stringify(outputRows[0].toolResult), /Fixture Bash result 9\./);
    assert.deepEqual(bashResults, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    console.log("PASS continuation budget: real Bash result retained and resumed exactly once");
  }

  const runBudget = async (scenario) => {
    budgetReports.set(scenario, []);
    const usersBefore = (await sessionDetail()).messages.filter((message) => message.role === "user").length;
    assert.equal((await invoke("agentPrompt", { sessionId, content: `Fixture background budget case ${scenario}` })).ok, true);
    const finalSteps = scenario === "resume" ? [9, 10] : [9];
    const firstBatches = Array.from({ length: 8 }, (_, index) => [index + 1]);
    for (const steps of [...firstBatches, finalSteps]) {
      const labels = steps.map((step) => `${scenario}-${step}`);
      await until(async () => labels.every((label) => workers.has(label)) && (await status())?.isRunning === false,
        `${labels.join(", ")}: parent turn ended`);
      await Promise.all(labels.map((label) => releaseWorker(label, `Fixture budget report ${label}.`)));
    }
    await until(async () => await currentPause() && await pauseVisible() &&
      (await subagentSnapshot()).pendingDeliveryCount === finalSteps.length,
    `${scenario}: every report of the ninth batch remains pending and pauses the Composer`);
    assert.deepEqual(budgetReports.get(scenario), firstBatches);
    if (scenario === "resume") {
      await page.evaluate("window.__asyncSchedulingBeforeReload = true");
      await page.call("Page.reload", {});
      await until(() => page.evaluate("!window.__asyncSchedulingBeforeReload && !!window.__PI_DESKTOP__"), "fresh renderer context");
      await page.evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");
      assert.equal(await currentPause(), true, "Main keeps the pause through renderer reload");
      await until(() => page.evaluate(`(() => {
        const row = document.querySelector('[data-sidebar-session-row="${sessionId}"]');
        const button = row?.querySelector('button.thread-item-main');
        if (!button) {
          for (const toggle of document.querySelectorAll('[data-action="toggle-project-collapse"][aria-expanded="false"]')) toggle.click();
          return false;
        }
        button.click();
        return true;
      })()`), "reopen the paused session after bootstrap");
      await until(pauseVisible, "paused Composer restores after renderer reload");
      await until(() => visiblePauseButton(0), "click Continue background work");
    } else if (scenario === "stop") {
      await until(() => visiblePauseButton(1), "click Stop all in pause bar");
    } else {
      await page.evaluate(`window.__PI_DESKTOP__.setSettingsTab('behavior')`);
      await until(() => page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.settings-menu-select-trigger')]
          .find(element => element.textContent.trim() === '8');
        if (!button) return false;
        button.click();
        return true;
      })()`), "open the continuation limit setting");
      await until(() => page.evaluate(`(() => {
        const option = [...document.querySelectorAll('[role=option]')]
          .find(element => element.textContent.trim() === '16');
        if (!option) return false;
        option.click();
        return true;
      })()`), "select limit 16 in Settings");
      await until(async () => (await invoke("settingsGet")).data.backgroundContinuationLimit === 16, "limit 16 saved in Host settings");
    }
    if (scenario !== "stop") await finalReport(scenario);
    await until(async () => !(await pauseVisible()) && !(await currentPause()) &&
      (await status())?.isRunning === false && (await subagentSnapshot()).pendingDeliveryCount === 0,
    `${scenario}: pause clears and sidecar drains`);
    const { messages } = await sessionDetail();
    assert.equal(messages.filter((message) => message.role === "user").length, usersBefore + 1,
      "background continuation adds no user message");
    const finalRows = messages.filter((message) => message.role === "tool" && message.toolName === "TaskReport" &&
      finalSteps.some((step) => JSON.stringify(message.toolResult ?? {}).includes(`Fixture budget report ${scenario}-${step}.`)));
    assert.equal(finalRows.length, scenario === "stop" ? 0 : 1);
    if (scenario !== "stop") {
      for (const step of finalSteps) assert.ok(JSON.stringify(finalRows[0].toolResult).includes(`Fixture budget report ${scenario}-${step}.`));
    }
    assert.deepEqual(budgetReports.get(scenario).map((batch) => batch.toSorted((a, b) => a - b)),
      scenario === "stop" ? firstBatches : [...firstBatches, finalSteps]);
    console.log(`PASS continuation budget: ${scenario}`);
  };

  await runBashBudget();
  await runBudget("resume");
  await runBudget("stop");
  assert.equal((await invoke("settingsSet", { backgroundContinuationLimit: 9 })).ok, false, "reject unsupported limits");
  await runBudget("raised");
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
