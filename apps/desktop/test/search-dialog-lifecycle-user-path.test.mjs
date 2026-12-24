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
import { SearchDialog } from "./src/components/SearchDialog";
import { api } from "./src/lib/api";
import { useSessionSearchState } from "./src/hooks/use-session-search";
import "./src/styles/overlays.css";
import "./src/styles/session-search.css";

const makeSessions = size => Array.from({ length: size }, (_, i) => ({
  id: "s" + i, title: "Session " + i, updatedAt: new Date(1000 * i).toISOString(),
}));
const sessions = makeSessions(64);
const calls = [], commands = [], navigations = [];
let finishSelection, closes = 0, refreshes = 0;
api.searchCommands = async query => { commands.push(query); return { commands: [] }; };
api.searchSessions = async (query, offset = 0) => {
  calls.push({ query, offset });
  const session = sessions[offset + 1];
  return { hits: [{ session, messageCount: 1, matches: [{
    messageId: "hit" + offset, role: "user", createdAt: session.updatedAt, snippet: query,
  }] }], nextOffset: offset ? null : 1 };
};
useAppStore.setState({
  sessions, sessionMeta: {}, activeSessionId: null, page: "chat",
  refreshSessions: async () => { refreshes++; },
  selectSession: id => new Promise(resolve => {
    finishSelection = () => { useAppStore.setState({ activeSessionId: id }); resolve(); };
  }),
  navigateTranscript: target => navigations.push(target),
});
const show = open => flushSync(() => root.render(
  <SearchDialog open={open} onClose={() => { closes++; }} />,
));
const input = () => document.querySelector(".search-input");
const key = key => flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", {
  key, bubbles: true, cancelable: true,
})));
const query = text => flushSync(() => useSessionSearchState.getState().setQuery(text));
window.probe = async () => {
  show(false);
  query("needle");
  show(true);
  await until(() => document.querySelector(".search-message-hit"), "first page");
  check(input().value === "needle", "query was lost");
  key("ArrowDown"); key("ArrowDown"); key("ArrowDown");
  check(input().getAttribute("aria-activedescendant") === "global-search-option-3", "load more index");
  key("Enter");
  await until(() => document.querySelectorAll(".search-message-hit").length === 2, "second page");
  check(calls.length === 2 && calls[1].offset === 1, "pagination offset");
  key("ArrowUp");
  key("Enter");
  check(finishSelection, "selection was not started");
  show(false);
  show(true);
  finishSelection();
  await frame();
  check(!navigations.length && !closes, "late selection affected the reopened dialog");
  check(input().value === "needle" && refreshes === 2, "reopen did not refresh");
  await until(() => document.querySelector(".search-message-hit"), "missing reopened result");
  useAppStore.setState({ activeSessionId: null });
  key("ArrowDown"); key("Enter");
  query("changed");
  finishSelection();
  await frame();
  check(!navigations.length && !closes, "old selection outlived a query change");
  await until(() => document.querySelector(".search-message-hit") && calls.at(-1).query === "changed", "new query");
  key("ArrowDown"); key("ArrowDown"); key("Enter");
  await until(() => closes === 1, "selection did not close");
  check(navigations.length === 1 && navigations[0].messageId === "hit0" &&
    navigations[0].query === "changed", "wrong message navigation");
  query("cancel");
  show(false);
  const before = calls.length + commands.length;
  query("");
  let reads = 0;
  flushSync(() => useAppStore.setState({ sessions: [{ ...sessions[0],
    get title() { reads++; return "Hidden"; },
    get updatedAt() { reads++; return sessions[0].updatedAt; },
  }] }));
  await new Promise(resolve => setTimeout(resolve, 210));
  check(calls.length + commands.length === before, "pending timers outlived close");
  check(reads === 0 && !input(), "closed dialog processed an update");
  let finishNew;
  useAppStore.setState({ newSession: () => new Promise(resolve => { finishNew = resolve; }) });
  api.searchCommands = async () => ({
    commands: [{ id: "builtin.session.new", title: "Synthetic command" }],
  });
  show(true);
  key("Enter");
  show(false);
  show(true);
  finishNew();
  await frame();
  check(closes === 1, "late creation closed a new dialog");
  finishNew = undefined;
  const command = () => [...document.querySelectorAll(".search-item")]
    .find(node => node.textContent.includes("Synthetic command"));
  await until(command, "command did not load");
  flushSync(() => command().click());
  show(false);
  show(true);
  finishNew();
  await frame();
  check(closes === 1, "late command closed a new dialog");
  flushSync(() => root.unmount());
};
`;

test("global search drops closed work and stale navigation across remounts", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "search-dialog-lifecycle-"));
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
