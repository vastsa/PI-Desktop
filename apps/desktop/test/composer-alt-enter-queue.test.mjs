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
import React, { useRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { useComposerSubmit } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerSubmit";
import { ComposerInput } from "../../apps/desktop/src/features/chat/composer/ComposerInput";
import { referenceInputFor } from "../../apps/desktop/src/lib/composer-reference-input";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { IPC } from "@pi-desktop/shared";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const noop = () => {};
const results = [];
function Fixture({ runActive, modelReady, useQueue = false }) {
  const ref = useRef(null);
  const controller = useComposerSubmit({
    value: "", draftKey: "s1", activeSessionId: "s1", modelReady,
    sendBlocked: false, steeringAllowed: true, invalidateComposerTransforms: noop,
    pasting: false, activeFileReferences: [], t: (key) => key,
    showToast: (message) => results.push(["toast", message]),
    sendPrompt: useQueue ? useAppStore.getState().sendPrompt : async (content, _draft, _session, _accepted, immediateSend) => {
      results.push(["send", content, immediateSend === true]);
      window.lastEvidence = referenceInputFor(_draft);
      return true;
    },
    steerPrompt: useQueue ? useAppStore.getState().steerPrompt : async (content) => {
      results.push(["steer", content]);
      return true;
    },
    draft: {
      ref, draftRevision: () => 1,
      draftSnapshot: (text) => ({ text, fileReferences: [] }),
      clearDraftForKey: () => { ref.current.textContent = ""; }, restoreDraftForKey: noop,
    },
  });
  const ac = { open: false, close: noop, hasItems: false, items: [], highlight: 0, setHighlight: noop };
  return <ComposerInput inputRef={ref} value="" placeholderText="" placeholderKey="fixture"
    inputBlocked={false} pasting={false} enterToSend runActive={runActive} composerAc={ac}
    onCopy={noop} onPaste={noop} onAcceptCompletion={noop}
    onSubmit={(steering, promoteDraft) => {
      const steeringTurn = steering === true;
      window.submission = controller.submit(steeringTurn, !steeringTurn && promoteDraft === true);
    }}
    onInsertNewline={noop} onInput={noop} onCompositionStart={noop} onCompositionEnd={noop}
    onSettledInput={noop} onFocus={noop} onBlur={noop} onHistoryNavigate={() => false} />;
}

const rootNode = createRoot(document.getElementById("root"));
const settle = async () => {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 40));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};
const editor = () => document.querySelector(".composer-input");
const pressAltEnter = () => editor().dispatchEvent(
  new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }),
);

window.prepareReference = async () => {
  flushSync(() => rootNode.render(<Fixture key="reference" runActive={false} modelReady />));
  await settle();
  editor().focus();
};
window.submitReference = async (prefill) => {
  window.lastEvidence = null;
  if (prefill) editor().textContent = prefill;
  pressAltEnter();
  await settle();
  return window.lastEvidence;
};
window.composerAltProbe = async () => {
  flushSync(() => rootNode.render(<Fixture key="blocked" runActive={false} modelReady={false} />));
  await settle();
  editor().textContent = "needs model";
  pressAltEnter();
  await settle();
  if (JSON.stringify(results) !== JSON.stringify([["toast", "errors.MODEL_NOT_CONFIGURED"]])) {
    return { passed: false, stage: "model-ready", results };
  }

  results.length = 0;
  flushSync(() => rootNode.render(<Fixture key="idle" runActive={false} modelReady />));
  await settle();
  editor().textContent = "idle draft";
  pressAltEnter();
  await settle();
  if (JSON.stringify(results) !== JSON.stringify([["send", "idle draft", true]])) {
    return { passed: false, stage: "idle", results };
  }

  results.length = 0;
  flushSync(() => rootNode.render(<Fixture key="active" runActive modelReady />));
  await settle();
  editor().textContent = "steer draft";
  pressAltEnter();
  await settle();
  if (JSON.stringify(results) !== JSON.stringify([["steer", "steer draft"]])) {
    return { passed: false, stage: "active", results };
  }
  results.length = 0;
  useAppStore.setState({ activeSessionId: "s1", sessions: [{ id: "s1", source: "desktop" }],
    runningSessions: { s1: true }, isRunning: true, agentStatuses: { s1: { currentTurnId: "turn" } } });
  const save = Promise.withResolvers();
  const row = { sessionId: "s1", content: "follow-up", id: "durable", position: 1, createdAt: "2026-01-01T00:00:00Z" };
  window.piDesktop = { invoke: async (channel, request) => {
    if (channel === IPC.invoke.agentQueueList) return { ok: true, data: { entries: [row] } };
    results.push([channel, request.content ?? request.turnId]);
    if (channel === IPC.invoke.agentQueuePush) await save.promise;
    return { ok: true, data: row };
  } };
  flushSync(() => rootNode.render(<Fixture key="queue" runActive modelReady useQueue />));
  editor().textContent = row.content;
  editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  const first = window.submission;
  pressAltEnter();
  if (editor().textContent || results.length !== 1) return { passed: false, stage: "saving", results };
  save.resolve();
  await Promise.all([first, window.submission]);
  if (JSON.stringify(results) !== JSON.stringify([
    [IPC.invoke.agentQueuePush, row.content], [IPC.invoke.agentQueuePrioritize, row.id],
  ])) return { passed: false, stage: "promoted", results };
  return { passed: true };
};
`;

test("ComposerInput Alt+Enter checks idle drafts, steers active turns and promotes a just-queued Enter", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
  timeout: 60_000,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-composer-alt-enter-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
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
    await writeFile(join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 800, height: 500,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      offscreen: process.platform === "win32" } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.composerAltProbe()");
    const id = "acf45b8e-c537-45f5-a447-456613651fde";
    const link = "pi-desktop://session/" + id;
    await win.webContents.executeJavaScript("window.prepareReference()");
    await win.webContents.insertText(link);
    const typed = await win.webContents.executeJavaScript("window.submitReference()");
    const resubmitted = await win.webContents.executeJavaScript("window.submitReference(" + JSON.stringify(link) + ")");
    require("node:assert/strict").deepEqual(typed, { composerInputTargets: [id] });
    require("node:assert/strict").deepEqual(resubmitted, typed);
    console.log("COMPOSER_ALT_PROBE " + JSON.stringify(result));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-4000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("COMPOSER_ALT_PROBE "));
    assert.ok(line, output.slice(-4000));
    assert.deepEqual(JSON.parse(line.slice("COMPOSER_ALT_PROBE ".length)), { passed: true });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
