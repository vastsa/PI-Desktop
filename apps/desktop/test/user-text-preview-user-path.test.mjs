import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { isolatedWindowArgs, repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const desktop = join(root, "apps/desktop");
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { useAppStore } from "./src/stores/app-store";
import "./src/styles/tokens.css";
import "./src/styles/base.css";
import "./src/styles/ui-kit.css";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });
window.piDesktop = { platform: "darwin", on() { return () => {}; },
  invoke() { throw new Error("Unexpected IPC"); } };
const root = createRoot(document.getElementById("root"));
const frame = () => new Promise(requestAnimationFrame);
function check(condition, reason) { if (!condition) throw new Error(reason); }
async function until(predicate, reason) {
  for (let i = 0; i < 180; i++) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(reason);
}
import { MessageRow } from "./src/features/chat/transcript/MessageRow";
import { TranscriptSearchContext } from "./src/lib/transcript-search-context";
import { DisclosureAnchorContext } from "./src/lib/disclosure-anchor-context";
import "./src/styles/chat-shell.css";
import "./src/styles/messages.css";
import "./src/styles/chat-links.css";

const message = content => ({ id: "sample", role: "user", status: "complete",
  createdAt: "2026-01-02T00:00:00Z", content });
const anchors = [];
const reportAnchor = node => anchors.push(node?.className);
const show = (value, request = null) => flushSync(() => root.render(
  <TranscriptSearchContext.Provider value={request}>
    <DisclosureAnchorContext.Provider value={reportAnchor}>
      <MessageRow key={value.id} message={value} isRunning={false} />
    </DisclosureAnchorContext.Provider>
  </TranscriptSearchContext.Provider>,
));
const body = () => document.querySelector(".message-user-text");
const toggle = () => document.querySelector(".user-text-toggle");
const click = node => flushSync(() => node.click());
const selected = () => {
  const selection = getSelection();
  selection.selectAllChildren(body());
  const text = selection.toString();
  selection.removeAllRanges();
  return text;
};
window.probe = async () => {
  const original = message("f".repeat(65536));
  let copied;
  Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async text => { copied = text; },
  } });
  useAppStore.setState({ prepareUserMessageEdit: async () => original });
  show(original);
  const initial = body().textContent.length;
  await frame();
  check(toggle()?.getAttribute("aria-expanded") === "false", "missing collapsed toggle");
  check(selected() === original.content.slice(0, 1024), "collapsed selection");
  click(document.querySelector(".message-actions .copy-btn"));
  check(copied === original.content, "message copy lost text");
  click(toggle());
  check(selected() === original.content, "expanded selection lost text");
  click(toggle());
  check(body().textContent.length === initial, "collapse lost its bound");
  check(anchors.length === 2 && anchors.every(name => name.includes("user-text-toggle")), "reading anchors");
  show(original, { messageId: original.id, requestId: 1 });
  check(body().textContent === original.content, "search did not reveal in the same render");
  click(toggle());
  click(document.querySelectorAll(".message-actions .copy-btn")[1]);
  await until(() => document.querySelector(".message-edit-input"), "edit did not open");
  check(document.querySelector(".message-edit-input").value === original.content, "edit lost text");
  click(document.querySelector(".message-edit-cancel"));
  const first = "https://example.invalid/first";
  const second = "https://example.invalid/" + "q".repeat(1500);
  show({ ...message(first + " then " + second), id: "links" });
  const links = () => [...body().querySelectorAll(".chat-text-link")];
  check(links().length === 1 && links()[0].textContent === first, "partial link became clickable");
  check(links()[0].dataset.sourceStart === "0", "first link offset");
  click(toggle());
  check(links().length === 2 && links()[1].textContent === second, "full link missing");
  check(Number(links()[1].dataset.sourceStart) === first.length + 6, "second link offset");
  const six = Array(6).fill("short").join("\n");
  show({ ...message(six), id: "six" });
  await frame();
  check(!toggle(), "short message gained a toggle");
  show({ ...message(six + "\nseven"), id: "seven" });
  await until(toggle, "seven lines did not collapse");
  const short = { ...message("a word ".repeat(28)), id: "resize" };
  show(short);
  await frame();
  check(!toggle(), "wide message overflowed");
  document.getElementById("root").style.width = "132px";
  await until(toggle, "narrow message did not fold");
  document.getElementById("root").style.width = "";
  await until(() => !toggle(), "wide message did not reset");
  check(initial === 1024, "unbounded first render");
  flushSync(() => root.unmount());
};
`;

test("collapsed user text preserves selection, copy, edit, search and resizing", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "user-text-preview-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: desktop, loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
      // esbuild bundles CSS without the desktop Tailwind plugin.
      plugins: [{ name: "theme", setup(context) {
        context.onLoad({ filter: /tokens\.css$/ }, async ({ path }) => ({
          contents: (await readFile(path, "utf8")).replace("@theme {", ":root {"), loader: "css",
        }));
      } }],
      loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
    });
    await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'">
      <link rel="stylesheet" href="renderer.css"><div id="root"></div><script type="module" src="renderer.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 960, height: 720, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (_, details) => {
    if (details.level === "error") console.error(details.message);
  });
  await win.loadFile(require("node:path").join(__dirname, "index.html"));
  await win.webContents.executeJavaScript("window.probe()");
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const run = promisify(execFile);
    await run(resolveElectronBinary(root).electronBinary,
      [...isolatedWindowArgs(join(temp, "profile")), join(temp, "main.cjs")], { env, timeout: 45_000 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
