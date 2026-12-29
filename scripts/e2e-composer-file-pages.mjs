#!/usr/bin/env node
/** Real isolated Electron regression for paging complete @ file indexes. */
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
const temp = await mkdtemp(join(tmpdir(), "pi-composer-file-pages-"));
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
    entryPoints: [join(root, "scripts/e2e/composer-file-pages.tsx")],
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
  const invoke = async (action, entries) => window.webContents.executeJavaScript("globalThis.autocompletePagesProbe(" + JSON.stringify(action) + "," + JSON.stringify(entries ?? null) + ")");
  const capture = async name => {
    if (!process.env.PI_E2E_ARTIFACT_DIR) return;
    fs.mkdirSync(process.env.PI_E2E_ARTIFACT_DIR, { recursive: true });
    fs.writeFileSync(path.join(process.env.PI_E2E_ARTIFACT_DIR, name+".png"), (await window.webContents.capturePage()).toPNG());
  };
  try {
    await window.loadFile(path.join(__dirname, "index.html"));
    const entries = JSON.parse(fs.readFileSync(path.join(__dirname, "entries.json"), "utf8"));
    const first = await invoke("init", entries);
    console.log("FIRST_PAGE " + JSON.stringify(first));
    await capture("first-page");
    const expected = JSON.parse(fs.readFileSync(path.join(__dirname, "expected.json"), "utf8"));
    assert(first.rows.length === 50 && !first.found);
    assert.deepEqual(first.rows, expected.slice(0, 50));
    assert(first.next, "a complete index with >50 matches needs navigation");
    const narrow = await invoke("narrow");
    assert(narrow.next && narrow.pagerFits && narrow.menuWidth <= 320 && narrow.menuContent <= narrow.menuWidth + 1);
    await invoke("wide");
    let page = first;
    const seen = new Set(first.rows);
    for (let i=0; i<12 && page.next && !page.found; i++) {
      page = await invoke(i === 0 ? "down" : "next");
      assert(page.rows.length <= 50 && page.rows.length > 0);
      for (const row of page.rows) { assert(!seen.has(row), "duplicate between pages"); seen.add(row); }
      assert(page.query === "@composer" && page.focused && page.searches === 0 && page.sends === 0);
    }
    assert(page.found, "reported deep file never became reachable");
    console.log("DEEP_PAGE " + JSON.stringify(page));
    await invoke("reveal");
    await capture("deep-page");
    const back = await invoke("up");
    assert(!back.found && back.previous, "previous page should return to an earlier slice");
    const again = await invoke("next");
    assert.deepEqual(again.rows, page.rows);
    let end = again;
    while (end.next) {
      end = await invoke("next");
      for (const row of end.rows) { assert(!seen.has(row), "duplicate between pages"); seen.add(row); }
    }
    assert.deepEqual([...seen], expected, "all pages preserve the full ranking");
    assert(end.previous && !end.next);
    assert.deepEqual((await invoke("down")).rows, end.rows, "PageDown on last page must not change rows");
    // Query, fresh token and refreshed index each reset while on a later page.
    const refined = await invoke("refine");
    assert(refined.found && !refined.next && !refined.previous);
    const reset = await invoke("reset");
    assert.deepEqual(reset.rows, first.rows);
    assert((await invoke("next")).previous);
    assert(!(await invoke("clear")).visible);
    assert.deepEqual((await invoke("reset")).rows, first.rows, "new token at same position resets page");
    const later = await invoke("next");
    assert(later.previous);
    const refreshed = await invoke("refresh-index");
    assert(refreshed.indexes > later.indexes && !refreshed.previous);
    assert.deepEqual(refreshed.rows, first.rows, "same-workspace index refresh resets page");
    assert((await invoke("next")).previous);
    const swapped = await invoke("workspace");
    assert.deepEqual(swapped.rows, first.rows, "workspace change resets page");
    let selected = swapped;
    for (let i=0; i<12 && selected.next && !selected.found; i++) selected = await invoke("next");
    const final = await invoke("accept");
    assert.deepEqual(final.accepted, ["apps/desktop/src/features/chat/composer/hooks/useComposerCompletions.ts"]);
    assert.equal(final.sends, 0);
    await invoke("reset");
    const dir = await invoke("directory");
    assert(dir.rows.includes("apps/desktop/src/features/chat/composer"), "current directory row remains selectable");
    assert(dir.next, "directory fixture has more than one page");
    const pending = await invoke("accept-directory");
    assert(pending.pendingDirectory, "directory resolve request started");
    const dirNext = await invoke("next");
    assert(dirNext.rows.includes("apps/desktop/src/features/chat/composer") && dirNext.rows.length <= 50);
    const resolved = await invoke("resolve-directory");
    assert.deepEqual(resolved.accepted, [
      "apps/desktop/src/features/chat/composer/hooks/useComposerCompletions.ts",
      "/another-synthetic-project/apps/desktop/src/features/chat/composer",
    ], "paging must not discard an already-accepted directory");
    // Actual draft changes still invalidate a pending accept.
    await invoke("directory");
    assert((await invoke("accept-directory")).pendingDirectory);
    await invoke("refine");
    const stale = await invoke("resolve-directory");
    assert.equal(stale.query, "@useComposerCompletions");
    assert.deepEqual(stale.accepted, resolved.accepted, "stale directory cannot modify edited draft");
    await invoke("reset");
    const limited = await invoke("truncated");
    assert(!limited.next && !limited.previous && limited.searches > 0 && limited.rows.length <= 50);
    const remote = await invoke("remote");
    assert(!remote.next && !remote.previous && remote.rows.length <= 50);
    console.log("FILE_PAGES_PROBE PASS");
    app.quit();
  } catch (error) { console.error("FILE_PAGES_PROBE FAIL: " + error.stack); app.exit(1); }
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
