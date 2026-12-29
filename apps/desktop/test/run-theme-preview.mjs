// Standalone browser regression. No Electron, desktop profile, or application server.
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const chrome = process.env.CHROME_BIN || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium", "/usr/bin/google-chrome",
].find(existsSync);
assert(chrome, "Set CHROME_BIN to a local Chromium executable");

// Check the host JSX separately: a preview-only wrapper must not be able to
// silently keep a removed production selector alive.
const owners = {
  "components/SidebarSessionRow": ["thread-item", "thread-item-title"],
  "components/SidebarNavigation": ["sidebar-primary-item"],
  "features/chat/transcript/ToolRow": ["tool-row", "tool-row-header", "tool-row-body", "tool-row-state", "tool-row-status", "tool-spinner"],
  "features/chat/transcript/MessageRow": ["message-row", "prose-chat"],
  "features/chat/transcript/AssistantTurn": ["message-row assistant"],
  "components/Composer": ["composer-shell"],
  "features/chat/composer/ComposerInput": ["composer-input"],
  "components/ChatSurface": ["empty-hero"],
  "components/Markdown": ["code-block"],
  "features/settings/primitives": ["settings-card-block"],
  "components/ui": ["btn", "settings-toggle"],
  "components/Toast": ["toast"],
  "components/workpanel/WorkPanel": ["work-panel"],
  "components/workpanel/ReviewHistoryToolbar": ["review-round-toolbar"],
  "components/SessionRenameDialog": ["overlay", "dialog"],
  "components/ContextMenu": ["context-menu", "context-menu-item"],
};
for (const [file, classes] of Object.entries(owners)) {
  const jsx = await readFile(join(root, "src", file + ".tsx"), "utf8");
  for (const name of classes) {
    assert.match(jsx, new RegExp('className=[^>]{0,160}?["` ]' + name + '(?=["` $])'), `${file}: ${name}`);
  }
}

const scratch = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "preview-browser-"));
const result = Promise.withResolvers();
let server, browser, timer;
try {
  server = await createServer({
    server: { host: "127.0.0.1", port: randomInt(20000, 45000), hmr: false, watch: null, open: false },
    root, configFile: false, cacheDir: join(scratch, "vite"), logLevel: "error",
    plugins: [react(), tailwindcss(), {
      name: "preview-browser-test",
      transformIndexHtml() {
        return [
          { tag: "script", injectTo: "head-prepend", children: `
            performance.setResourceTimingBufferSize(10000);
            const effects = [];
            const originalStorage = [localStorage, sessionStorage];
            for (const store of originalStorage) store.setItem('preview-canary', 'private-marker');
            for (const method of ['getItem', 'setItem', 'removeItem', 'clear', 'key']) {
              const original = Storage.prototype[method];
              Storage.prototype[method] = function(...args) {
                effects.push('storage:' + method);
                return original.apply(this, args);
              };
            }
            for (const method of ['open', 'deleteDatabase']) {
              indexedDB[method] = () => { effects.push('indexedDB:' + method); throw Error(method); };
            }
            for (const method of ['read', 'write', 'readText', 'writeText']) {
              navigator.clipboard[method] = () => { effects.push('clipboard:' + method); throw Error(method); };
            }
            for (const name of ['AudioContext', 'Notification']) {
              window[name] = class { constructor() { effects.push(name); throw Error(name); } };
            }
            window.open = () => { effects.push('window.open'); return null; };
            const fetchResource = window.fetch;
            window.fetch = (input, init) => {
              const url = new URL(input.url ?? input, location.href);
              if (url.origin !== location.origin || (init?.method ?? input.method ?? 'GET') !== 'GET') {
                effects.push('fetch:' + url.protocol);
                throw Error('unexpected network call');
              }
              return fetchResource(input, init);
            };
            const report = (body) => navigator.sendBeacon('/__preview_result', JSON.stringify(body));
            addEventListener('error', event => report({error: event.error?.stack || event.message}));
            addEventListener('unhandledrejection', event => report({error: String(event.reason)}));
          ` },
          { tag: "script", attrs: { type: "module" }, injectTo: "body", children: `
            import { verifyThemePreview } from '/test/theme-preview.browser.mjs';
            const stats = await verifyThemePreview();
            if (window.piDesktop || originalStorage.some(store => store['preview-canary'] !== 'private-marker')) effects.push('isolation');
            for (const entry of performance.getEntriesByType('resource')) {
              const url = new URL(entry.name);
              if (url.pathname === '/src/theme-preview/Scenes.tsx') window.sawPreview = true;
              if ((url.protocol !== 'data:' && url.origin !== location.origin) ||
                  /^\\/src\\/(App\\.tsx|lib\\/app-language\\.ts|plugins\\/renderer-host\\/PluginRendererHost\\.tsx)$/.test(url.pathname)) effects.push(url.pathname);
            }
            if (!window.sawPreview) effects.push('missing resource instrumentation');
            report({ ...stats, effects });
          ` },
        ];
      },
      configureServer(vite) {
        vite.middlewares.use("/__preview_result", async (req, res) => {
          let data = "";
          for await (const chunk of req) data += chunk;
          res.end();
          try { result.resolve(JSON.parse(data)); } catch (error) { result.reject(error); }
        });
      },
    }],
  });
  await server.listen();
  const url = `http://127.0.0.1:${server.httpServer.address().port}/?themePreview=1`;
  console.log(`Testing ${url} (${Object.keys(owners).length} host JSX owners)`);
  browser = spawn(chrome, ["--headless", "--disable-gpu", "--no-first-run", "--disable-background-networking",
    `--user-data-dir=${join(scratch, "profile")}`, url], { stdio: "ignore" });
  browser.on("error", result.reject);
  browser.on("exit", code => result.reject(new Error(`Chromium exited: ${code}`)));
  timer = setTimeout(() => result.reject(new Error("Preview browser timed out")), 90000);
  const stats = await result.promise;
  assert(!stats.error, stats.error);
  assert.deepEqual(stats.effects, []);
  console.log(stats);
} finally {
  clearTimeout(timer);
  if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
    const exit = once(browser, "exit");
    browser.kill();
    await exit;
  }
  await server?.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
