#!/usr/bin/env node
/** Real isolated Electron regression for lazy-loading complete @ file indexes. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(root);
const temp = await mkdtemp(join(tmpdir(), "pi-composer-file-lazy-load-"));
try {
  // Stable CI data exercises the same >50 failure without coupling tests
  // to the future size of this repository. --repo-index reproduces #3282's
  // exact reported index using only tracked public source paths.
  const files = process.argv.includes("--repo-index")
    ? execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean)
    : [
        ...Array.from({ length: 170 }, (_, i) => `src/composer-${String(i).padStart(3, "0")}.ts`),
        "apps/desktop/src/features/chat/composer/hooks/useComposerCompletions.ts",
        ...Array.from({ length: 155 }, (_, i) => `apps/desktop/src/features/chat/composer/components/fixture-${i}.tsx`),
      ];
  const dirs = new Set();
  for (const file of files) for (let d = dirname(file); d !== "."; d = dirname(d)) dirs.add(d);
  const entries = [...files.map(path => ({ path, kind: "file" })), ...[...dirs].map(path => ({ path, kind: "dir" }))];
  assert(entries.length < 8000, "This fixture is a complete index");
  await writeFile(join(temp, "entries.json"), JSON.stringify(entries));
  const { fuzzyMatchPath, compareMatches } = await import(join(root, "packages/shared/dist/index.js"));
  const expected = entries.map(entry => ({ entry, match: fuzzyMatchPath("composer", entry.path, entry.kind) }))
    .filter(row => row.match)
    .sort((a, b) => compareMatches({ score: a.match.score, text: a.entry.path }, { score: b.match.score, text: b.entry.path }))
    .map(row => row.entry.path);
  await writeFile(join(temp, "expected.json"), JSON.stringify(expected));
  await build({
    entryPoints: [join(root, "scripts/e2e/composer-file-lazy-load.tsx")],
    outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "iife", jsx: "automatic",
    loader: { ".woff": "file", ".woff2": "file", ".ttf": "file", ".png": "dataurl" },
    define: { "import.meta.env.DEV": "false", "process.env.NODE_ENV": '"production"' },
    alias: {
      "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
    },
    nodePaths: [join(root, "apps/desktop/node_modules")],
    plugins: [{ name: "local-url-assets", setup(build) {
      build.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({ path: join(resolveDir, path.slice(0, -4)), namespace: "local-url-asset" }));
      build.onLoad({ filter: /.*/, namespace: "local-url-asset" }, async ({ path }) => ({ contents: await readFile(path), loader: "file" }));
    } }],
  });
  const renderer = join(root, "apps/desktop/out/renderer");
  const appHtml = await readFile(join(renderer, "index.html"), "utf8");
  const css = [...appHtml.matchAll(/href="([^" ]+\.css)"/g)].map(match => match[1]);
  assert(css.length, "Build desktop before running");
  await cp(join(renderer, "assets"), join(temp, "assets"), { recursive: true });
  await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:"><title>Complete file index fixture</title>${css.map(path => `<link rel="stylesheet" href="${path}">`).join("")}<body><script src="renderer.js"></script>`);
  await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 820, height: 680, webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.webContents.on("console-message", event => console.error(event.message));
  const invoke = async (action, entries) => window.webContents.executeJavaScript("globalThis.autocompleteLazyLoadProbe(" + JSON.stringify(action) + "," + JSON.stringify(entries ?? null) + ")");
  const capture = async name => {
    if (!process.env.PI_E2E_ARTIFACT_DIR) return;
    fs.mkdirSync(process.env.PI_E2E_ARTIFACT_DIR, { recursive: true });
    fs.writeFileSync(path.join(process.env.PI_E2E_ARTIFACT_DIR, name+".png"), (await window.webContents.capturePage()).toPNG());
  };
  try {
    await window.loadFile(path.join(__dirname, "index.html"));
    const entries = JSON.parse(fs.readFileSync(path.join(__dirname, "entries.json"), "utf8"));
    const first = await invoke("init", entries);
    console.log("FIRST_BATCH " + JSON.stringify(first));
    await capture("first-batch");
    const expected = JSON.parse(fs.readFileSync(path.join(__dirname, "expected.json"), "utf8"));
    assert(first.rows.length === 50 && !first.found);
    assert.deepEqual(first.rows, expected.slice(0, 50));
    // Dispatch a genuine Chromium wheel event into this isolated renderer.
    window.webContents.debugger.attach("1.3");
    const wheel = async (state, deltaY = state.scrollHeight - state.clientHeight - state.scrollTop + 2) => {
      assert(state.point && state.clientHeight > 0, "scrollable list has a real hit point");
      await window.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseWheel", ...state.point, deltaX: 0, deltaY,
      });
      return invoke("inspect");
    };
    let loaded = await wheel(first);
    assert.equal(loaded.rows.length, 100, "scrolling to the bottom automatically appends the next batch");
    assert(!first.pager && first.hasMore, "no pagination controls");
    assert.deepEqual(loaded.rows, expected.slice(0, 100));
    assert(loaded.scrollTop > 0 && loaded.scrollTop >= first.scrollHeight - first.clientHeight - 64, "append must not snap back to top");
    const narrow = await invoke("narrow");
    assert(narrow.menuWidth <= 320 && narrow.menuContent <= narrow.menuWidth + 1);
    loaded = await invoke("wide");
    while (loaded.hasMore && !loaded.found) {
      const previous = loaded;
      loaded = await wheel(loaded);
      assert(loaded.rows.length > previous.rows.length && loaded.rows.length <= previous.rows.length + 50);
      assert.deepEqual(loaded.rows.slice(0, previous.rows.length), previous.rows);
      assert(loaded.query === "@composer" && loaded.focused && loaded.searches === 0 && loaded.sends === 0);
    }
    assert(loaded.found, "reported deep file never became reachable");
    console.log("DEEP_MATCH " + JSON.stringify({ count: loaded.rows.length, rank: expected.indexOf("apps/desktop/src/features/chat/composer/hooks/useComposerCompletions.ts") + 1, scrollTop: loaded.scrollTop }));
    await invoke("reveal");
    await capture("deep-match");
    let end = await invoke("inspect");
    while (end.hasMore) {
      const count = end.rows.length;
      end = await wheel(end);
      assert(end.rows.length > count && end.rows.length <= count + 50);
    }
    assert.deepEqual(end.rows, expected, "all batches preserve the full rank with no duplicates or omissions");
    assert.deepEqual((await wheel(end)).rows, end.rows, "scrolling after exhaustion cannot add rows");
    console.log("COMPLETE " + JSON.stringify({ entries: entries.length, matches: end.rows.length }));
    // Keyboard traverses the unloaded tail without wrapping to the first row.
    await invoke("clear");
    assert.deepEqual((await invoke("reset")).rows, first.rows);
    const keyboard = await invoke("keyboard-50");
    assert.equal(keyboard.selected, expected[50], "ArrowDown crosses rows 50/51 without wrapping");
    assert(keyboard.rows.length >= 100 && keyboard.focused && keyboard.scrollTop > 0);
    assert.equal((await invoke("keyboard-up")).selected, expected[49]);
    // Query, fresh token and refreshed index each reset while on a later batch.
    const refined = await invoke("refine");
    assert(refined.found && !refined.hasMore && refined.scrollTop === 0);
    const reset = await invoke("reset");
    assert.deepEqual(reset.rows, first.rows);
    assert((await invoke("duplicate-tail")).rows.length === 100, "duplicate tail events append exactly once");
    assert(!(await invoke("clear")).visible);
    assert.deepEqual((await invoke("reset")).rows, first.rows, "new token at same position resets list");
    const later = await invoke("duplicate-tail");
    const refreshed = await invoke("refresh-index");
    assert(refreshed.indexes > later.indexes && refreshed.scrollTop === 0);
    assert.deepEqual(refreshed.rows, first.rows, "same-workspace index refresh resets list");
    await invoke("duplicate-tail");
    const swapped = await invoke("workspace");
    assert.deepEqual(swapped.rows, first.rows, "workspace change resets list");
    // IME freezes the list even if the scroll reaches its end.
    await invoke("compose");
    assert.deepEqual((await invoke("duplicate-tail")).rows, first.rows);
    await invoke("scroll-top");
    await invoke("end-compose");
    let selected = await invoke("inspect");
    while (selected.hasMore && !selected.found) {
      const count = selected.rows.length;
      selected = await wheel(selected);
      assert(selected.rows.length > count, "subsequent wheel reaches more matches");
    }
    assert(selected.found);
    const final = await invoke("accept");
    assert.deepEqual(final.accepted, ["apps/desktop/src/features/chat/composer/hooks/useComposerCompletions.ts"]);
    assert.equal(final.sends, 0);
    await invoke("reset");
    const dir = await invoke("directory");
    const dirPath = "apps/desktop/src/features/chat/composer";
    assert.equal(dir.rows.at(-1), dirPath, "current directory is the last selectable row");
    assert(dir.hasMore && dir.rows.length === 50);
    await capture("directory-before-wheel");
    assert(dir.directoryPoint, "current-directory action must be hit-testable before exhausting file matches");
    const key = async (name, code) => {
      for (const type of ["keyDown", "keyUp"]) {
        await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", { type, key: name, code: name, windowsVirtualKeyCode: code });
      }
      return invoke("inspect");
    };
    const dirByKey = await key("ArrowUp", 38);
    assert.equal(dirByKey.selected, dirPath, "ArrowUp from the top hit reaches the current-directory action");
    assert(dirByKey.directoryPoint && dirByKey.hasMore, "keyboard selection must be visible before exhausting matches");
    const afterWheel = await wheel(dirByKey);
    assert(afterWheel.rows.length > dir.rows.length && afterWheel.directoryPoint, "real wheel append leaves current-directory action visible");
    assert.equal(afterWheel.selected, dirPath, "wheel append preserves selected directory identity");
    await capture("directory-after-wheel");
    // Mouse hit test and native Chromium button input, not a synthetic mousedown
    // directly targeted at a potentially clipped DOM node.
    const click = async (point) => {
      assert(point, "completion action must be visible");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await window.webContents.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
      }
      return invoke("inspect");
    };
    await invoke("clear");
    const dirAgain = await invoke("directory");
    const pending = await click(dirAgain.directoryPoint);
    assert(pending.pendingDirectory, "directory resolve request started");
    const dirNext = await invoke("duplicate-tail");
    assert.equal(dirNext.rows.at(-1), dirPath);
    assert.equal(dirNext.rows.filter(row => row === dirPath).length, 1);
    assert(dirNext.rows.length > dirAgain.rows.length && dirNext.rows.length <= dirAgain.rows.length + 50);
    assert.deepEqual(dirNext.rows.slice(0, dir.rows.length - 1), dir.rows.slice(0, -1),
      "already loaded children retain their rank while the directory stays last");
    const resolved = await invoke("resolve-directory");
    assert.deepEqual(resolved.accepted, [
      "apps/desktop/src/features/chat/composer/hooks/useComposerCompletions.ts",
      "/another-synthetic-project/apps/desktop/src/features/chat/composer",
    ], "loading more must not discard an already-accepted directory");
    await invoke("directory");
    assert((await invoke("accept-directory")).pendingDirectory);
    await invoke("refine");
    const stale = await invoke("resolve-directory");
    assert.equal(stale.query, "@useComposerCompletions");
    assert.deepEqual(stale.accepted, resolved.accepted, "stale directory cannot modify edited draft");
    await invoke("clear");
    const plugin = await invoke("plugin");
    assert(plugin.hasMore && plugin.pluginPoint && plugin.secondPluginPoint, "plugin group is hit-testable before file exhaustion");
    const pluginKey = await key("ArrowUp", 38);
    assert.equal(pluginKey.selected, "Second fixture plugin action");
    const pluginFirst = await key("ArrowUp", 38);
    assert.equal(pluginFirst.selected, "Fixture plugin action");
    const pluginMore = await wheel(pluginFirst);
    assert(pluginMore.hasMore && pluginMore.pluginPoint, "file scroll must preserve plugin visibility");
    assert.equal(pluginMore.selected, "Fixture plugin action");
    await capture("plugin-after-wheel");
    const pluginAccepted = await key("Enter", 13);
    assert(!pluginAccepted.visible && pluginAccepted.query !== "@composer" && pluginAccepted.sends === 0, "keyboard accepts plugin without sending");
    const pluginAgain = await invoke("reset");
    assert(pluginAgain.hasMore && pluginAgain.pluginPoint);
    const pluginClick = await click(pluginAgain.pluginPoint);
    assert(!pluginClick.visible && pluginClick.query !== "@composer" && pluginClick.sends === 0, "mouse accepts plugin without sending");
    await invoke("reset");
    const tailByKey = await key("ArrowUp", 38);
    assert.equal(tailByKey.selected, "Second fixture plugin action");
    const nextByKey = await key("ArrowDown", 40);
    assert.equal(nextByKey.selected, expected[50], "Down beyond the last action loads the next file batch");
    assert(nextByKey.hasMore && nextByKey.pluginPoint && nextByKey.rows.length === 102);
    console.log("TAIL_ACTIONS PASS: directory mouse/keyboard, plugin mouse/keyboard, retained selection and continued lazy loading");
    await invoke("remove-plugin");
    await invoke("reset");
    const limited = await invoke("truncated");
    assert(!limited.hasMore && limited.searches > 0 && limited.rows.length <= 50);
    assert.deepEqual((await invoke("duplicate-tail")).rows, limited.rows);
    const remote = await invoke("remote");
    assert(!remote.hasMore && remote.rows.length <= 50);
    assert.deepEqual((await invoke("duplicate-tail")).rows, remote.rows);
    console.log("FILE_LAZY_LOAD_PROBE PASS");
    app.quit();
  } catch (error) { console.error("FILE_LAZY_LOAD_PROBE FAIL: " + error.stack); app.exit(1); }
});
`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: "inherit" });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 45000);
  try {
    const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    assert.equal(code, 0);
  } finally { clearTimeout(timeout); }
} finally { await rm(temp, { recursive: true, force: true }); }
