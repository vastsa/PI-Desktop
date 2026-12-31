import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary, showFrameFixture } from "../../../scripts/e2e/boot.mjs";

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
import { TranscriptDisclosureProvider, DisclosureScope, disclosureKey, useAutomaticDisclosure } from "../../apps/desktop/src/features/chat/transcript/disclosure";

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

function Nested({ automaticOpen }) {
  const parent = useAutomaticDisclosure(automaticOpen, undefined, disclosureKey("fixture", "parent"));
  const child = useAutomaticDisclosure(automaticOpen, undefined, disclosureKey("fixture", "child"));
  return <div className="row nested-parent">
    <button ref={parent.titleRef} className="parent-title" aria-expanded={parent.open} onClick={parent.toggle}>parent</button>
    <div ref={parent.bodyRef} className="parent-body" hidden={!parent.open} {...parent.bodyEvents}>
      <DisclosureScope disclosure={parent}>
        <div className="row nested-child">
          <button ref={child.titleRef} className="child-title" aria-expanded={child.open} onClick={child.toggle}>child</button>
          <div ref={child.bodyRef} className="child-body" hidden={!child.open} {...child.bodyEvents}>
            <button className="inner">Open details</button>
            <p className="prose">Text the reader is selecting.</p>
          </div>
        </div>
      </DisclosureScope>
    </div>
  </div>;
}

function Pane({ id, visible, rows, automaticOpen }) {
  return <div className="session-pane" data-pane={id} data-visible={visible ? "true" : "false"}
    aria-hidden={visible ? undefined : true} inert={visible ? undefined : true}
    style={visible ? undefined : { position: "absolute", inset: 0, visibility: "hidden", contentVisibility: "hidden", pointerEvents: "none" }}>
    {Array.from({ length: rows }, (_, index) => <Row key={index} id={id + "-" + index} automaticOpen={automaticOpen} />)}
  </div>;
}

let outsideRenders = 0;
/** A controlled input, so every simulated keystroke commits through React like the composer. */
function Outside() {
  const [value, setValue] = React.useState("");
  outsideRenders++;
  return <input className="outside" value={value} onChange={(event) => setValue(event.target.value)} />;
}

const view = createRoot(document.getElementById("root"));
let generation = 0;
const renderTree = (children) => flushSync(() => view.render(
  <TranscriptDisclosureProvider key={generation}>
    <Outside />
    {children}
  </TranscriptDisclosureProvider>));
const render = (automaticOpen) => renderTree(<Row id="row" automaticOpen={automaticOpen} />);
const renderPanes = (panes) => renderTree(panes.map((pane) => <Pane key={pane.id} {...pane} />));
const remount = (automaticOpen) => { generation++; render(automaticOpen); };
const frame = () => new Promise(requestAnimationFrame);
const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await frame(); await frame(); };
const $ = (selector) => document.querySelector(selector);
function check(condition, message) { if (!condition) throw new Error(message); }
const isOpen = () => !$(".body").hidden && $(".title").getAttribute("aria-expanded") === "true";

const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
const typeOutside = (count) => {
  const input = $(".outside");
  input.focus();
  const before = outsideRenders;
  for (let index = 0; index < count; index++) {
    setNativeValue.call(input, "draft " + index);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.dispatchEvent(new Event("selectionchange"));
  }
  check(outsideRenders > before, "Typing did not commit through React");
};

/*
 * Reading updates React queued but never rendered. An eager bailout still
 * queues the update on the hook until the component renders again - in a
 * hidden pane or a settled turn, that can be hours (#2988). Counts pending
 * hook updates by walking each row's fiber up to its function component.
 */
function queuedUpdates() {
  let rows = 0;
  let total = 0;
  for (const row of document.querySelectorAll(".row")) {
    const key = Object.keys(row).find((name) => name.startsWith("__reactFiber$"));
    let fiber = key ? row[key] : undefined;
    while (fiber && typeof fiber.type !== "function") fiber = fiber.return;
    if (!fiber) throw new Error("A row has no React fiber to inspect");
    rows++;
    for (let hook = fiber.memoizedState; hook; hook = hook.next) {
      const pending = hook.queue?.pending;
      if (!pending) continue;
      let update = pending.next;
      do { total++; update = update.next; } while (update !== pending.next);
    }
  }
  return { rows, total };
}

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
  typeOutside(300);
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

  // Reading inside a nested level holds every level above it.
  generation++;
  renderTree(<Nested automaticOpen={true} />); await settle();
  $(".nested-child .inner").focus(); await settle();
  renderTree(<Nested automaticOpen={false} />); await settle();
  check(!$(".parent-body").hidden && !$(".child-body").hidden,
    "Completion hid a nested body the reader was in");
  $(".outside").focus(); await settle();
  check($(".parent-body").hidden && $(".child-body").hidden,
    "Leaving a nested body did not release its hold");

  // A visible pane and a hidden retained pane of settled rows: typing must not
  // queue a reading update on any of them.
  generation++;
  renderPanes([
    { id: "a", visible: true, rows: 200, automaticOpen: false },
    { id: "b", visible: false, rows: 200, automaticOpen: false },
  ]);
  await settle();
  const idle = queuedUpdates();
  check(idle.rows === 400, "Expected all 400 rows to be inspected, saw " + idle.rows);
  check(idle.total === 0, "Idle rows held " + idle.total + " queued reading updates");
  typeOutside(300);
  await settle();
  const typed = queuedUpdates();
  check(typed.total === 0, "Typing queued " + typed.total + " reading updates on idle rows");

  // Swapping the retained panes keeps the hidden pane's rows mounted, and the
  // visible pane's events queue nothing for the hidden pane.
  const retained = $('[data-pane="b"] .row');
  renderPanes([
    { id: "a", visible: false, rows: 200, automaticOpen: false },
    { id: "b", visible: true, rows: 200, automaticOpen: false },
  ]);
  await settle();
  check($('[data-pane="b"] .row') === retained, "Switching panes remounted the retained rows");
  typeOutside(300);
  await settle();
  const swapped = queuedUpdates();
  check(swapped.total === 0, "Switching panes queued " + swapped.total + " reading updates");

  // The pane that just became visible still holds a row the reader enters.
  renderPanes([
    { id: "a", visible: false, rows: 200, automaticOpen: false },
    { id: "b", visible: true, rows: 200, automaticOpen: true },
  ]);
  await settle();
  const heldBody = $('[data-pane="b"] .row .body');
  heldBody.querySelector(".inner").focus(); await settle();
  renderPanes([
    { id: "a", visible: false, rows: 200, automaticOpen: false },
    { id: "b", visible: true, rows: 200, automaticOpen: false },
  ]);
  await settle();
  check(!heldBody.hidden, "Completion hid the body the reader was in after a pane switch");
  $(".outside").focus(); await settle();
  check(heldBody.hidden, "Leaving the body did not release the hold after a pane switch");
  check(queuedUpdates().total === 0, "The held row left queued reading updates");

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
  const win = new BrowserWindow({ show: ${showFrameFixture}, width: 800, height: 600,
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
