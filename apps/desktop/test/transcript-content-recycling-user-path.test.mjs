import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary, showFrameFixture } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

/*
 * Prose recycling in a real renderer (#2988), with the production row and
 * pane containment: content-visibility skips far rows, and a hidden pane skips
 * everything. Reading, typing, and selecting must not read prose geometry;
 * far prose is still released at its measured height and restored on return,
 * a hidden pane changes nothing until shown, and distant prose inside one long
 * turn is released once that turn is laid out.
 */
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { TranscriptProse } from "../../apps/desktop/src/features/chat/transcript/TranscriptProse";

const ROWS = 120;
const paragraph = (index, part) => "Message " + index + ", part " + part + ". " +
  "Ordinary transcript prose with **emphasis** and a [link](https://example.com). ".repeat(12);
const sources = Array.from({ length: ROWS }, (_, index) => [0, 1, 2].map((part) => paragraph(index, part)).join("\n\n"));

const frame = () => new Promise(requestAnimationFrame);
const idle = () => new Promise((resolve) => requestIdleCallback(resolve, { timeout: 3000 }));
function check(condition, message) { if (!condition) throw new Error(message); }
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const viewport = () => $(".thread-scroll");
const prose = (index) => $('[data-row="' + index + '"] .prose-chat');
const isMounted = (index) => prose(index).dataset.transcriptContent === "mounted";
const mountedRows = () => $$(".message-row").filter((row) => row.querySelector('[data-transcript-content="mounted"]')).length;
const states = () => $$(".prose-chat").map((element) => element.dataset.transcriptContent).join();
let root;

/** Frames plus idle periods until no shell changes state. */
async function settle() {
  let previous = "";
  for (let round = 0; round < 40; round++) {
    await frame(); await frame(); await idle();
    const current = $$(".prose-chat").map((element) => element.dataset.transcriptContent[0]).join("");
    if (current === previous) return;
    previous = current;
  }
  throw new Error("Prose recycling did not settle");
}

function visibleRowsMounted(label) {
  const bounds = viewport().getBoundingClientRect();
  const visible = $$(".message-row").filter((row) => {
    const rect = row.getBoundingClientRect();
    return rect.bottom > bounds.top && rect.top < bounds.bottom;
  });
  check(visible.length > 0, label + ": no visible rows");
  for (const row of visible) {
    const content = row.querySelector(".prose-chat");
    check(content.dataset.transcriptContent === "mounted" && content.textContent.includes("Message " + row.dataset.row),
      label + ": visible row " + row.dataset.row + " is not rendered");
  }
}

let reads = 0;
const read = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function () {
  if (this.classList.contains("prose-chat")) reads++;
  return read.call(this);
};

window.recyclingProbe = async () => {
  await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: {} } } });
  root = createRoot($("#root"));
  flushSync(() => root.render(<>
    <div className="session-pane" data-visible="true">
      <section className="thread-scroll">
        {sources.map((source, index) => <div className="message-row assistant" data-row={index} key={index}>
          <TranscriptProse source={source} streaming={false} />
        </div>)}
      </section>
    </div>
    <input className="composer" />
  </>));
  await settle();
  visibleRowsMounted("top");
  const initial = mountedRows();
  check(initial < ROWS / 2, "far rows were never released: " + initial + " of " + ROWS + " mounted");
  check(!isMounted(ROWS - 1), "the last row stayed rendered far below the reader");

  // Typing in the composer fires selection changes without reading prose geometry.
  $(".composer").focus();
  reads = 0;
  for (let index = 0; index < 300; index++) {
    $(".composer").value = "draft " + index;
    $(".composer").setSelectionRange(index % 7, index % 7);
    document.dispatchEvent(new Event("selectionchange"));
    if (index % 30 === 0) await frame();
  }
  await settle();
  const typingReads = reads;
  check(typingReads === 0, "typing read prose geometry " + typingReads + " times");

  // Released prose keeps its measured height, and traversal does not accumulate content.
  const firstHeight = prose(0).getBoundingClientRect().height;
  const peaks = [];
  for (const fraction of [0.5, 1, 0.25, 0]) {
    viewport().scrollTop = fraction * (viewport().scrollHeight - viewport().clientHeight);
    await settle();
    visibleRowsMounted("scroll " + fraction);
    peaks.push(mountedRows());
    if (fraction === 1) {
      check(!isMounted(0), "the first row stayed rendered at the bottom");
      check(prose(0).style.height === firstHeight + "px",
        "placeholder height " + prose(0).style.height + " differs from measured " + firstHeight + "px");
    }
  }
  check(Math.max(...peaks) < ROWS / 2, "traversal accumulated rendered rows: " + peaks.join(","));

  // A selection holds prose that leaves the buffer until the reader lets go.
  window.getSelection().selectAllChildren(prose(0).querySelector("p"));
  viewport().scrollTop = viewport().scrollHeight;
  await settle();
  check(isMounted(0), "selected prose was released");
  window.getSelection().removeAllRanges();
  await settle();
  check(!isMounted(0), "collapsing the selection did not release far prose");

  // A hidden pane keeps exactly what it rendered, even when the reader's hold
  // ends and the pane narrows meanwhile; once shown, it follows the reader again.
  viewport().scrollTop = 0;
  await settle();
  window.getSelection().selectAllChildren(prose(0).querySelector("p"));
  viewport().scrollTop = viewport().scrollHeight;
  await settle();
  check(isMounted(0), "selected prose was released before hiding");
  const before = states();
  const pane = $(".session-pane");
  pane.dataset.visible = "false";
  await settle();
  window.getSelection().removeAllRanges();
  pane.style.width = "600px";
  await settle();
  check(states() === before, "a hidden pane changed rendered prose");
  pane.style.width = "";
  pane.dataset.visible = "true";
  await settle();
  visibleRowsMounted("shown");
  check(!isMounted(0), "a hold that ended while hidden kept far prose once shown");

  // Narrowing while hidden must not render every released row when the pane
  // returns: far prose keeps its placeholder until the reader reaches it again.
  pane.dataset.visible = "false";
  await settle();
  pane.style.width = "600px";
  await settle();
  pane.dataset.visible = "true";
  await settle();
  visibleRowsMounted("shown at a hidden width");
  const afterHiddenNarrow = mountedRows();

  check(afterHiddenNarrow < ROWS / 2,
    "a hidden width change rendered every released row: " + afterHiddenNarrow + " of " + ROWS);
  check(!isMounted(0), "the first row rendered at once after a hidden width change");
  viewport().scrollTop = 0;
  await settle();
  visibleRowsMounted("top at a hidden width");
  check(isMounted(0), "far prose did not render after returning at the new width");
  check(!isMounted(ROWS - 1), "far prose at the other end stayed rendered after returning");
  pane.style.width = "";
  await settle();
  return { initial, typingReads, peaks, afterHiddenNarrow };
};

/*
 * A turn inside the entry buffer but beyond the rows content-visibility lays
 * out grows long, so its new prose first reports no position. Once the reader
 * reaches the turn, it is laid out and its distant prose is released.
 */
window.longTurnProbe = async () => {
  const PARTS = 40;
  root.unmount();
  root = createRoot($("#root"));
  const renderTurn = (parts) => flushSync(() => root.render(<div className="session-pane" data-visible="true">
    <section className="thread-scroll">
      {[0, 1, 2].map((index) => <div className="message-row assistant" data-row={index} key={index}>
        <TranscriptProse source={sources[index]} streaming={false} />
      </div>)}
      <div className="message-row assistant" data-row="turn">
        <div className="turn">
          {sources.slice(0, parts).map((source, index) => <TranscriptProse source={source} streaming={false} key={index} />)}
        </div>
      </div>
    </section>
  </div>));
  renderTurn(1);
  await settle();
  renderTurn(PARTS);
  await settle();
  const turn = $('[data-row="turn"]');
  const parts = () => [...turn.querySelectorAll(".prose-chat")];
  check(parts().length === PARTS, "the long turn did not render its prose");
  viewport().scrollTop = turn.offsetTop - 100;
  await settle();
  const bounds = viewport().getBoundingClientRect();
  const visible = parts().filter((element) => {
    const rect = element.getBoundingClientRect();
    return rect.bottom > bounds.top && rect.top < bounds.bottom;
  });
  check(visible.length > 0 && visible.every((element) => element.dataset.transcriptContent === "mounted"),
    "visible prose in the long turn is not rendered");
  const mounted = parts().filter((element) => element.dataset.transcriptContent === "mounted").length;
  check(mounted < PARTS / 2, "distant prose inside the long turn stayed rendered: " + mounted + " of " + PARTS);
  check(parts().at(-1).dataset.transcriptContent !== "mounted", "the end of the long turn stayed rendered");
  return { mounted, parts: PARTS };
};
`;

test("prose recycling follows the reader in a real renderer, without reading geometry on input or changing a hidden pane", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async (t) => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-prose-recycling-"));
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
      plugins: [{ name: "assets", setup(builder) {
        builder.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({ path: join(resolveDir, path.slice(0, -4)), namespace: "asset" }));
        builder.onLoad({ filter: /.*/, namespace: "asset" }, async ({ path }) => ({ contents: await readFile(path), loader: "file" }));
      } }],
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8"><title>Prose recycling</title>
<style>
body { margin: 0; }
.session-pane { position: relative; width: 760px; height: 600px; }
.session-pane[data-visible="false"] { position: absolute; inset: 0; visibility: hidden; content-visibility: hidden; pointer-events: none; }
.thread-scroll { height: 600px; overflow: auto; overflow-anchor: none; }
.message-row { display: flex; padding: 12px 0; content-visibility: auto; contain-intrinsic-size: auto 140px; }
.prose-chat, .turn { width: 100%; }
</style><div id="root"></div><script type="module" src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: ${showFrameFixture}, width: 800, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    win.webContents.focus();
    const result = await win.webContents.executeJavaScript("window.recyclingProbe()");
    result.longTurn = await win.webContents.executeJavaScript("window.longTurnProbe()");
    console.log("PROSE_RECYCLING " + JSON.stringify(result));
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
    const timeout = setTimeout(() => child.kill("SIGKILL"), 90_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally { clearTimeout(timeout); }
    assert.equal(code, 0, output.slice(-6000));
    const results = output.split(/\r?\n/).filter((line) => line.startsWith("PROSE_RECYCLING "))
      .map((line) => JSON.parse(line.slice("PROSE_RECYCLING ".length)));
    assert.equal(results.length, 1, output.slice(-6000));
    t.diagnostic(JSON.stringify(results[0]));
    assert.equal(results[0].typingReads, 0);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
