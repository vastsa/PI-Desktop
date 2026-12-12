import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useComposerPlaceholder } from "../../apps/desktop/src/hooks/useComposerPlaceholder";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

let clock = Date.parse("2026-01-01T00:00:00.000Z");
Date.now = () => clock;
const originalSetInterval = window.setInterval.bind(window);
const originalClearInterval = window.clearInterval.bind(window);
const intervals = new Map();
let nextInterval = 0;
window.setInterval = (callback, delay) => {
  const id = ++nextInterval;
  intervals.set(id, { callback, delay });
  return id;
};
window.advanceClock = (milliseconds) => { clock += milliseconds; };
window.fireIntervals = (delay) => {
  let fired = 0;
  flushSync(() => {
    for (const timer of [...intervals.values()]) {
      if (timer.delay === delay) {
        fired += 1;
        timer.callback();
      }
    }
  });
  return fired;
};
window.restoreIntervals = () => {
  window.setInterval = originalSetInterval;
  window.clearInterval = originalClearInterval;
};

const store = useAppStore;
const user = (sessionId) => ({
  id: "user-" + sessionId,
  turnId: sessionId + ":turn-user",
  role: "user",
  content: "hello",
  createdAt: new Date(clock).toISOString(),
  status: "complete",
});
const assistant = (id, content, overrides = {}) => ({
  id,
  role: "assistant",
  content,
  createdAt: new Date(clock).toISOString(),
  status: "streaming",
  providerWaitMs: 1200,
  ...overrides,
});
const send = (sessionId, turnId, event) => store.getState().handleAgentEvent({
  sessionId,
  turnId,
  ts: clock,
  event,
});
function beginSession(sessionId, turnId, messageId) {
  store.setState({
    activeSessionId: sessionId,
    messages: [user(sessionId)],
    isRunning: false,
  });
  send(sessionId, turnId, { type: "agent_start", messageIds: [] });
  send(sessionId, turnId, {
    type: "message_start",
    message: assistant(messageId, "abcdefgh"),
  });
}

function ComposerProbe() {
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const running = useAppStore((state) => state.isRunning);
  const messages = useAppStore((state) => state.messages);
  const view = useComposerPlaceholder({
    activeSessionId,
    running,
    messages,
    waitingForFirstResponse: running && messages.every((message) => message.role === "user"),
  });
  const metrics = view.metrics;
  const placeholder = !running
    ? "Type / for commands"
    : metrics?.ttftMs === undefined
      ? "Measuring TTFT… · TPS —"
      : metrics.tps === undefined
        ? "TTFT " + (metrics.ttftMs / 1000).toFixed(1) + "s · TPS —"
        : "TTFT " + (metrics.ttftMs / 1000).toFixed(1) + "s · TPS " + metrics.tps + " tokens/s";
  return React.createElement("textarea", {
    "aria-label": "composer",
    "data-metrics": metrics?.ttftMs === undefined ? "" : String(metrics.ttftMs) + ":" + String(metrics.tps ?? "waiting"),
    placeholder,
    readOnly: true,
    value: "",
  });
}

store.setState({ activeSessionId: "session-a", messages: [user("session-a")], isRunning: true });
const rootNode = createRoot(document.getElementById("root"));
rootNode.render(React.createElement(ComposerProbe));
const settle = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
window.composerMetricsProbe = async () => {
  const placeholder = () => document.querySelector("textarea")?.getAttribute("placeholder") ?? "missing";
  const value = () => document.querySelector("textarea")?.getAttribute("data-metrics") ?? "missing";
  await settle();
  if (!placeholder().includes("Measuring TTFT")) throw new Error("initial wait state missing: " + placeholder());

  beginSession("session-a", "turn_01JHOST", "assistant-a");
  await settle();
  if (!store.getState().isRunning) throw new Error("agent_start did not set running state");
  if (value() !== "1200:waiting" || !placeholder().includes("TTFT 1.2s · TPS —")) {
    throw new Error("TTFT should show immediately while TPS awaits its sample: " + placeholder() + " / " + value());
  }

  const deltaMessage = assistant("assistant-a", "abcdefghijklmnop");
  send("session-a", "turn_01JHOST", {
    type: "message_update",
    message: deltaMessage,
    stream: "delta",
    deltaText: "ijklmnop",
  });
  await settle();
  if (store.getState().messages.at(-1).content !== "abcdefghijklmnop") {
    throw new Error("message_update delta was not projected into the active transcript");
  }
  if (value() !== "1200:waiting") throw new Error("TPS changed before the one-second refresh: " + value());

  window.advanceClock(1000);
  window.fireIntervals(1000);
  await settle();
  if (value() !== "1200:4") throw new Error("TPS did not refresh from live output estimate: " + value());

  store.setState({ activeSessionId: "session-b", messages: [user("session-b")], isRunning: false });
  await settle();
  if (value() !== "") throw new Error("old session metrics leaked after switch: " + value());

  beginSession("session-b", "turn_01JSECOND", "assistant-b");
  await settle();
  if (value() !== "1200:waiting") throw new Error("new session TTFT was not shown while TPS awaits sampling: " + value());
  const complete = { ...store.getState().messages.at(-1), status: "complete" };
  send("session-b", "turn_01JSECOND", { type: "message_end", message: complete });
  send("session-b", "turn_01JSECOND", { type: "agent_end", messageIds: ["assistant-b"] });
  await settle();
  if (value() !== "") throw new Error("metrics survived turn completion: " + value());

  rootNode.unmount();
  window.restoreIntervals();
  return { passed: true };
};
`;

test("composer metrics render Host events, throttle TPS, and clear across session lifecycle", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-composer-metrics-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), String.raw`
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 800, height: 300, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: process.platform === "win32" } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("COMPOSER_METRICS_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.composerMetricsProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("COMPOSER_METRICS_PROBE "));
    assert.ok(line, output.slice(-6000));
    assert.equal(JSON.parse(line.slice("COMPOSER_METRICS_PROBE ".length)).passed, true);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});