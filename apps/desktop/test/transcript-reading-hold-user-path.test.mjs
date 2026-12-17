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

/*
 * The reading hold in a real renderer (#2988): focus or a text selection inside
 * a disclosure body defers its automatic close, leaving the body releases it,
 * and an explicit toggle stays authoritative. The hold now dispatches only on a
 * real change, so a burst of unrelated selection events must leave it in step
 * with the DOM.
 */
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { TranscriptDisclosureProvider, disclosureKey, useAutomaticDisclosure } from "../../apps/desktop/src/features/chat/transcript/disclosure";

function Row({ id, automaticOpen }) {
  const disclosure = useAutomaticDisclosure(automaticOpen, undefined, disclosureKey("fixture", id));
  return <div className="row">
    <button ref={disclosure.titleRef} className="title" aria-expanded={disclosure.open} onClick={disclosure.toggle}>{id}</button>
    <div ref={disclosure.bodyRef} className="body" hidden={!disclosure.open} {...disclosure.bodyEvents}>
      <button className="inner">Open details</button>
      <p className="prose">Text the reader is selecting.</p>
    </div>
  </div>;
}

const view = createRoot(document.getElementById("root"));
let generation = 0;
const render = (automaticOpen) => flushSync(() => view.render(
  <TranscriptDisclosureProvider key={generation}>
    <input className="outside" />
    <Row id="row" automaticOpen={automaticOpen} />
  </TranscriptDisclosureProvider>));
const remount = (automaticOpen) => { generation++; render(automaticOpen); };
const frame = () => new Promise(requestAnimationFrame);
const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await frame(); await frame(); };
const $ = (selector) => document.querySelector(selector);
function check(condition, message) { if (!condition) throw new Error(message); }
const isOpen = () => !$(".body").hidden && $(".title").getAttribute("aria-expanded") === "true";

window.readingHoldProbe = async () => {
  // Focus inside the body keeps a completed row open until the reader leaves.
  remount(true); await settle();
  check(isOpen(), "A running row did not open automatically");
  $(".inner").focus(); await settle();
  render(false); await settle();
  check(isOpen(), "Completion hid the focused body");
  $(".outside").focus(); await settle();
  check(!isOpen(), "Leaving the body did not release the hold");

  // A text selection inside the body holds it until the selection collapses.
  remount(true); await settle();
  window.getSelection().selectAllChildren($(".prose")); await settle();
  render(false); await settle();
  check(isOpen(), "Completion hid the selected text");
  window.getSelection().removeAllRanges(); await settle();
  check(!isOpen(), "Collapsing the selection did not release the hold");

  // A burst of unrelated selection events must not desynchronize the hold.
  remount(true); await settle();
  $(".outside").focus();
  for (let index = 0; index < 300; index++) {
    $(".outside").value = "draft " + index;
    document.dispatchEvent(new Event("selectionchange"));
  }
  await settle();
  $(".inner").focus(); await settle();
  render(false); await settle();
  check(isOpen(), "The hold stopped tracking focus after unrelated events");
  $(".outside").focus(); await settle();
  check(!isOpen(), "The hold stopped releasing after unrelated events");

  // An explicit toggle stays authoritative over the hold and keeps focus.
  remount(true); await settle();
  $(".inner").focus(); await settle();
  flushSync(() => $(".title").click()); await settle();
  check(!isOpen(), "Toggle could not close a body the reader was inside");
  check(document.activeElement === $(".title"), "Closing the focused body lost keyboard focus");
  flushSync(() => view.unmount());
  return { passed: true };
};
`;

test("the reading hold defers automatic close and follows the reader in a real renderer", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-reading-hold-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"DEV":false,"MODE":"production"}' },
      loader: { ".css": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><title>Reading hold</title><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    win.webContents.focus();
    console.log("READING_HOLD " + JSON.stringify(await win.webContents.executeJavaScript("window.readingHoldProbe()")));
    app.exit(0);
  } catch (error) { console.error(error); app.exit(1); }
});
`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally { clearTimeout(timeout); }
    assert.equal(code, 0, output.slice(-6000));
    const results = output.split(/\r?\n/).filter((line) => line.startsWith("READING_HOLD "))
      .map((line) => JSON.parse(line.slice("READING_HOLD ".length)));
    assert.deepEqual(results, [{ passed: true }]);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
