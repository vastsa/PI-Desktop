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
window.clearInterval = (id) => intervals.delete(id);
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
  const currentTurnId = useAppStore((state) =>
    state.activeSessionId ? state.agentStatuses[state.activeSessionId]?.currentTurnId : undefined,
  );
  const view = useComposerPlaceholder({
    activeSessionId,
    running,
    allowIdleRotation: true,
    messages,
    waitingForFirstResponse: running && messages.every((message) => message.role === "user"),
    currentTurnId,
  });
  const metrics = view.metrics;
  const placeholder = !running
    ? "Type / for commands"
    : "TTFT " + ((metrics?.ttftMs ?? 0) / 1000).toFixed(1) + "s · TPS " +
      (metrics?.estimated ? "≈" : "") + String(metrics?.tps ?? 0) + " tokens/s";
  const placeholderKey = running ? "docked-runtime" : "docked-idle-" + String(view.compactIndex);
  return React.createElement(
    "div",
    null,
    React.createElement("textarea", {
      "aria-label": "composer",
      "data-metrics": metrics === undefined ? "" : String(metrics.ttftMs) + ":" + String(metrics.tps) + (metrics.estimated ? ":est" : ""),
      placeholder,
      readOnly: true,
      value: "",
    }),
    React.createElement("span", { key: placeholderKey, "data-placeholder": "true" }, placeholder),
  );
}

// Exercise the idle timer with a controlled clock in the same Electron renderer.
function checkIdleGuidance() {
  let now = 0;
  let focused = true;
  let hidden = false;
  Object.defineProperty(performance, "now", { value: () => now });
  Object.defineProperty(document, "hasFocus", { value: () => focused });
  Object.defineProperty(document, "hidden", { get: () => hidden });
  const timeouts = new Map();
  window.setTimeout = (callback, delay) => {
    const id = ++nextInterval;
    timeouts.set(id, { callback, at: now + delay });
    return id;
  };
  window.clearTimeout = (id) => timeouts.delete(id);
  const root = createRoot(document.getElementById("root"));
  function Hint({ visible }) {
    const { compactIndex } = useComposerPlaceholder({
      activeSessionId: null, running: false, messages: [], waitingForFirstResponse: false,
      allowIdleRotation: visible,
    });
    return String(compactIndex);
  }
  const render = (visible) => flushSync(() => root.render(React.createElement(Hint, { visible })));
  const expectHint = (index, next) => {
    const text = document.getElementById("root").textContent;
    const due = [...timeouts.values()].map(timer => timer.at);
    if (text !== String(index) || intervals.size || due.length !== next.length || due[0] !== next[0]) {
      throw new Error("unexpected hint or scheduled work: " + JSON.stringify({ now, text, due, intervals: intervals.size }));
    }
  };
  render(true);
  expectHint(0, [4000]);
  focused = false;
  window.dispatchEvent(new Event("blur"));
  expectHint(0, []);
  hidden = true;
  focused = true;
  window.dispatchEvent(new Event("focus"));
  expectHint(0, []);
  now = 10500;
  hidden = false;
  flushSync(() => document.dispatchEvent(new Event("visibilitychange")));
  expectHint(2, [12000]);
  hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  expectHint(2, []);
  hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  now = 12000;
  const [id, timer] = timeouts.entries().next().value;
  timeouts.delete(id);
  flushSync(() => timer.callback());
  expectHint(0, [16000]);
  render(false);
  expectHint(0, []);
  now = 16500;
  render(true);
  expectHint(1, [20000]);
  root.unmount();
  window.dispatchEvent(new Event("focus"));
  if (timeouts.size) throw new Error("hint work survived unmount");
}

store.setState({ activeSessionId: "session-a", messages: [user("session-a")], isRunning: true });
const rootNode = createRoot(document.getElementById("root"));
rootNode.render(React.createElement(ComposerProbe));
const settle = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
window.composerMetricsProbe = async () => {
  const placeholder = () => document.querySelector("textarea")?.getAttribute("placeholder") ?? "missing";
  const value = () => document.querySelector("textarea")?.getAttribute("data-metrics") ?? "missing";
  const placeholderNode = () => document.querySelector("[data-placeholder]");
  await settle();
  if (value() !== "0:0" || placeholder() !== "TTFT 0.0s · TPS 0 tokens/s") {
    throw new Error("initial round default missing: " + placeholder() + " / " + value());
  }
  const initialRunningNode = placeholderNode();

  beginSession("session-a", "turn_01JHOST", "assistant-a");
  await settle();
  if (!store.getState().isRunning) throw new Error("agent_start did not set running state");
  if (value() !== "1200:0" || placeholder() !== "TTFT 1.2s · TPS 0 tokens/s") {
    throw new Error("TTFT should show immediately with default 0 TPS before first sample: " + placeholder() + " / " + value());
  }
  if (placeholderNode() !== initialRunningNode) {
    throw new Error("running placeholder span remounted and flickered on TTFT update");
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
  if (value() !== "1200:0") throw new Error("TPS changed before the one-second refresh: " + value());

  window.advanceClock(1000);
  window.fireIntervals(1000);
  await settle();
  if (value() !== "1200:4:est") throw new Error("TPS did not refresh from live output estimate: " + value());
  if (placeholderNode() !== initialRunningNode) {
    throw new Error("running placeholder span remounted on live TPS update");
  }

  // Request #1 finishes and enters a tool call; fallback average TPS should take over without resetting TTFT.
  const firstComplete = {
    ...store.getState().messages.at(-1),
    status: "complete",
    modelStreamDurationMs: 2000,
    usage: { inputTokens: 10, outputTokens: 80, totalTokens: 90 },
  };
  send("session-a", "turn_01JHOST", { type: "message_end", message: firstComplete });
  await settle();
  window.advanceClock(1000);
  window.fireIntervals(1000);
  await settle();
  if (value() !== "1200:40" || placeholder() !== "TTFT 1.2s · TPS 40 tokens/s") {
    throw new Error("completed request should supply round TTFT and fallback average TPS: " + placeholder() + " / " + value());
  }

  // Request #2 starts with a lower TTFT: TTFT becomes round average (1000ms) and TPS holds fallback average (40).
  send("session-a", "turn_01JHOST", {
    type: "message_start",
    message: assistant("assistant-a-2", "", { providerWaitMs: 800 }),
  });
  await settle();
  if (value() !== "1000:40" || placeholder() !== "TTFT 1.0s · TPS 40 tokens/s") {
    throw new Error("request #2 start should show round-average TTFT and fallback average TPS: " + placeholder() + " / " + value());
  }
  if (placeholderNode() !== initialRunningNode) {
    throw new Error("running placeholder span remounted between requests");
  }

  store.setState({ activeSessionId: "session-b", messages: [user("session-b")], isRunning: false });
  await settle();
  if (value() !== "") throw new Error("old session metrics leaked after switch: " + value());

  beginSession("session-b", "turn_01JSECOND", "assistant-b");
  await settle();
  if (value() !== "1200:0") throw new Error("new session TTFT was not shown with default 0 TPS: " + value());
  const complete = { ...store.getState().messages.at(-1), status: "complete" };
  send("session-b", "turn_01JSECOND", { type: "message_end", message: complete });
  send("session-b", "turn_01JSECOND", { type: "agent_end", messageIds: ["assistant-b"] });
  await settle();
  if (value() !== "") throw new Error("metrics survived turn completion: " + value());

  rootNode.unmount();
  checkIdleGuidance();
  window.restoreIntervals();
  return { passed: true };
};
`;

test("composer skips hidden idle updates, preserves hint cadence and samples active turns", {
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