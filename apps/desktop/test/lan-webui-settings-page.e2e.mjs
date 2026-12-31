/** Desktop's Settings pages in a paired browser: the built page, a real listener and RACP Host. Needs `electron-vite build`. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { zhTW } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { webui } from "./helpers/lan-webui-fixture.mjs";
import { remoteLiveVoice } from "./helpers/remote-live-voice.mjs";

const { settingsPageAssets } = await import("../electron/main/lan-webui/settings-assets.ts");
const renderer = join(dirname(fileURLToPath(import.meta.url)), "../out/renderer");
const assets = new Map([...settingsPageAssets(renderer), ["/index.html", { type: "text/html", body: "<p id=home>home</p>" }]]);

const helpers = String.raw`
  const wait = async (read, label) => {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const value = read();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw new Error("timed out waiting for " + label + ": " + document.body.innerText.slice(0, 600));
  };
  const tab = async (name) => { const item = [...document.querySelectorAll(".settings-nav-item")].find((node) => node.innerText.trim().startsWith(name)); item.click(); await wait(() => item.classList.contains("active"), name); };
  const activeTabShown = () => { const rect = document.querySelector(".settings-nav-item.active").getBoundingClientRect(); return rect.left >= 0 && rect.right <= innerWidth; };
  /** Where a slide-in ends: a slow machine can still be playing it, and an endless one has no end. */
  const settled = () => { for (const motion of document.getAnimations()) if (Number.isFinite(motion.effect?.getComputedTiming().endTime)) motion.finish(); };
  /** What the system's file picker would answer. */
  const choose = (name, text) => { HTMLInputElement.prototype.click = function () { delete HTMLInputElement.prototype.click; const data = new DataTransfer(); if (name) data.items.add(new File([text], name)); this.files = data.files; this.dispatchEvent(new Event(name ? "change" : "cancel")); }; };
  const toast = (text) => wait(() => document.documentElement.innerText.includes(text), text);
  const overflow = () => document.documentElement.scrollWidth - innerWidth;
  /** Rows whose control covers their text, measured on the text itself: it can spill out of its box. */
  const covered = () => [...document.querySelectorAll(".settings-row")].filter((row) => {
    const copy = row.querySelector(".settings-row-copy");
    const control = row.querySelector(".settings-row-control > *")?.getBoundingClientRect();
    if (!copy || !control?.width) return false;
    const range = document.createRange();
    range.selectNodeContents(copy);
    return [...range.getClientRects()].some((text) => text.width && control.left < text.right - 1 && control.right > text.left + 1 && control.top < text.bottom - 1 && control.bottom > text.top + 1);
  }).map((row) => row.innerText);
`;

/** Pair in the page, open Settings and run `script` there; `shots` saves pictures for review. */
async function open(t, script, { roles, prepare, liveVoice, lanHttp = false, width = 390, height = 844 } = {}) {
  assert.ok(assets.has("/settings.html"), "run electron-vite build first");
  const settings = { theme: "dark", enterToSend: true, defaultMode: "agent", defaultPermissionMode: "ask", defaultProviderId: "local-ai", defaultModelId: "steady-chat" };
  const provider = {
    id: "local-ai", name: "Local AI", vendorKey: "custom", type: "openai_compatible", protocol: "openai", enabled: true, authKind: "api_key", hasSecret: true,
    baseUrl: "https://api.example.com/v1", supportsReasoning: false, supportedThinkingLevels: ["off"], createdAt: "2026-01-01", updatedAt: "2026-01-01",
    models: [{ id: "steady-chat", contextWindow: 128000, maxTokens: 8192, thinkingLevels: ["off"], defaultThinkingLevel: null }], defaultModelId: "steady-chat",
  };
  const bash = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
  const mcp = { id: "docs", label: "Docs", transport: "http", url: "https://mcp.example/v1", headers: { "X-Key": "mcp-secret-value" }, enabled: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const signIn = (event) => fixture.racpHost.observeEvent(IPC.event.mcpOauth, { loginId: "login", serverId: "docs", ...event });
  const plugins = [{
    id: "acme.search", name: "Search", version: "1.0.0", enabled: true, source: "market", permissions: ["fs.read"], ui: { panel: "panel.html" },
    settings: [{ key: "apiKey", type: "string", title: "API key", value: "plugin-secret-value" }, { key: "limit", type: "number", title: "Limit", value: 5 }],
  }];
  const listing = { id: "acme.notes", name: "Notes", description: "Keeps notes beside a session", author: "Acme", latestVersion: "2.0.0", updatedAt: "2026-01-01", permissionSummary: ["fs.read", "net.fetch"], installable: true };
  let release;
  const installs = (id, more) => fixture.racpHost.observeEvent(IPC.event.pluginInstallProgress, { pluginId: id, version: "2.0.0", phase: "download", attempt: 1, attempts: 2, source: "mirror-a", ...more });
  const instructions = { scope: "global", path: "/x/AGENTS.md", content: "Be brief.", exists: true };
  const received = [];
  const update = { mode: "in-app", preference: "manual", defaultPreference: "manual", automaticSupported: true, channel: "stable", status: "idle", currentVersion: "1.2.3", releasesUrl: "https://example.com/releases" };
  const computer = { grant: null };
  const groups = [{ id: "g", name: "Alpha", primaryPath: "/work/a", roots: [{ path: "/work/a", name: "a", position: 0 }], createdAt: 0, updatedAt: 0, pinned: false, lastOpenedAt: 1 }];
  const categories = Object.fromEntries(["application", "providers", "credentials", "mcp", "skills", "subagents", "instructions", "plugins", "automation", "memory"].map((name) => [name, true]));
  const sync = {
    configured: true, enabled: true, paused: false, locked: false, status: "upToDate", endpoint: "https://s3.example.com", region: "auto", bucket: "pi", prefix: "me", accessKeyId: "AKIA", pathStyle: false,
    deviceLabel: "Desktop", mode: "sync", categories, includeSecrets: false, includeMemory: true, automaticSync: true, mappings: [],
    pendingApprovals: [{ id: "a1", domain: "mcp", entityId: "docs", label: "Docs server", reason: "mapping", digest: "d", createdAt: "2026-01-01", mappingKey: "m" }],
  };
  const hosts = [{ hostKey: "box", label: "Build box", url: "wss://box.example.com", connected: true, status: "connected", transport: "ssh" }];
  const storage = { cacheBytes: 5 * 1024 * 1024 };
  const tasks = [{ id: "task-1", title: "Nightly check", prompt: "Look for regressions", cadence: "daily", schedule: { hour: 9, minute: 0, weekday: 0 }, mode: "agent", enabled: true, createdAt: "2026-01-01", updatedAt: "2026-01-01", nextRunAt: "2030-01-01T09:00:00Z", workspacePath: "/work/a", permissionMode: "ask" }];
  const runs = [{ id: "run-1", taskId: "task-1", sessionId: "s-a1", status: "completed", errorCode: null, startedAt: "2026-12-01T09:00:00Z", endedAt: "2026-12-01T09:01:00Z" }];
  const uploaded = [];
  const pageAssets = new Map(assets);
  if (lanHttp) {
    // Loopback is secure; simulate the missing API before the Settings module runs.
    const html = assets.get("/settings.html");
    pageAssets.set("/lan-http.js", { type: "text/javascript", body: "delete Crypto.prototype.randomUUID; window.lanHttp = !crypto.randomUUID;" });
    pageAssets.set("/settings.html", { ...html, body: html.body.toString().replace("<head>", '<head><script src="/lan-http.js"></script>') });
  }
  const fixture = await webui(t, { assets: pageAssets, liveVoice });
  fixture.handlers.set({
    [IPC.invoke.settingsGet]: () => ({ ...settings }),
    [IPC.invoke.settingsSet]: (patch) => { Object.assign(settings, patch); return { ok: true }; },
    [IPC.invoke.providersList]: () => ({ providers: [{ ...provider }] }),
    [IPC.invoke.providersSetSecret]: () => ({ provider }),
    [IPC.invoke.providersUpdate]: (input) => { const { secretValue: _key, ...rest } = input; Object.assign(provider, rest); return { provider }; },
    [IPC.invoke.providersTest]: () => ({ ok: true, network: "ok" }),
    [IPC.invoke.providersListModels]: () => ({ models: [{
      modelId: "steady-chat", displayName: "Steady", providerId: "local-ai", modalities: { input: ["text"], output: ["text"] }, reasoning: false,
      capabilities: ["text"], supportedThinkingLevels: ["off"], source: "discovered", contextWindow: 128000, maxTokens: 8192,
    }], source: "remote" }),
    [IPC.invoke.providersLookupModel]: () => ({ info: null }),
    [IPC.invoke.providersModelCatalogStatus]: () => ({ status: { loaded: true, source: "bundled", catalogPath: "/x", providerCount: 1, modelCount: 1 } }),
    [IPC.invoke.pluginProviderCatalog]: () => [],
    [IPC.invoke.commandShellList]: () => ({ configuredId: null, effective: bash, fallback: false, choices: [bash] }),
    [IPC.invoke.secretsHas]: () => ({ has: false }),
    [IPC.invoke.projectGroupList]: () => ({ groups: structuredClone(groups) }),
    [IPC.invoke.projectGroupCreate]: ({ name, folders }) => { const group = { ...groups[0], id: `g${groups.length}`, name, primaryPath: folders[0], roots: folders.map((path, position) => ({ path, name, position })) }; groups.push(group); return { group }; },
    [IPC.invoke.projectGroupInstructionsGet]: () => ({ content: "Use tabs." }),
    [IPC.invoke.projectGroupInstructionsSave]: ({ content }) => ({ content }),
    [IPC.invoke.projectCloneCheckout]: ({ parentPath }) => ({ path: `${parentPath}/tool`, name: "tool" }),
    [IPC.invoke.projectRemove]: ({ path }) => { groups.splice(groups.findIndex((group) => group.primaryPath === path), 1); return { removed: true, sessionsRemoved: 1, removedPaths: [path] }; },
    [IPC.invoke.mcpList]: ({ level } = {}) => ({ servers: level === "project" ? [] : [mcp], statuses: [{ serverId: "docs", state: "failed", toolCount: 0, message: "401", authRequired: true, updatedAt: 1 }] }),
    [IPC.invoke.mcpOauthStart]: () => {
      setTimeout(() => signIn({ kind: "authUrl", url: "https://auth.example/authorize", opened: false }), 20);
      return { ok: true, loginId: "login" };
    },
    [IPC.invoke.mcpOauthRespond]: ({ url }) => {
      const ok = url.includes("state=right");
      if (ok) setTimeout(() => signIn({ kind: "done", status: { serverId: "docs", state: "ready", toolCount: 1, updatedAt: 1 } }), 20);
      return { ok };
    },
    [IPC.invoke.mcpUpsert]: (next) => { Object.assign(mcp, next); return { server: mcp }; },
    [IPC.invoke.skillList]: ({ level } = {}) => ({ skills: level === "project" ? [] : [{ id: "review", name: "Review", description: "Reviews a change", enabled: true, source: "created", path: "/x/SKILL.md", sizeBytes: 10, createdAt: "2026-01-01", updatedAt: "2026-01-01" }] }),
    [IPC.invoke.skillImport]: async ({ uploadPath }) => { uploaded.push(await readFile(uploadPath, "utf8")); return { skill: { id: "new", name: "Uploaded" } }; },
    [IPC.invoke.pluginInstallFromPackage]: async ({ uploadPath }) => { uploaded.push(await readFile(uploadPath, "utf8")); return { result: { plugin: plugins[0], upgraded: false, permissionDiff: [] } }; },
    [IPC.invoke.skillBuiltinList]: () => ({ builtins: [{ id: "b", name: "Built in", enabled: true }] }),
    [IPC.invoke.subagentList]: () => ({ subagents: [{ id: "scout", name: "scout", description: "Looks around", enabled: true, tools: ["Read"], path: "/x/scout.md", sizeBytes: 10, createdAt: "2026-01-01", updatedAt: "2026-01-01" }] }),
    [IPC.invoke.subagentCatalog]: () => ({ subagents: [], builtins: [], diagnostics: [], projectPath: null }),
    [IPC.invoke.pluginList]: () => ({ plugins: structuredClone(plugins) }),
    [IPC.invoke.pluginServices]: () => [],
    [IPC.invoke.projectList]: () => ({ projects: [{ id: 1, path: "/work/a", name: "Alpha", pinned: false, createdAt: 0, lastOpenedAt: 1 }] }),
    [IPC.invoke.sessionList]: () => ({ sessions: [{ id: "s-a1", title: "Fix login", projectPath: "/work/a", mode: "agent", updatedAt: "2026-11-01" }] }),
    [IPC.invoke.updatesGetState]: () => ({ ...update }),
    [IPC.invoke.updatesCheck]: () => {
      Object.assign(update, { status: "available", availableVersion: "2.0.0" });
      fixture.racpHost.observeEvent(IPC.event.updatesState, update);
      return { ...update };
    },
    [IPC.invoke.updatesDownload]: async () => {
      Object.assign(update, { status: "downloading", progressPercent: 40 });
      fixture.racpHost.observeEvent(IPC.event.updatesState, update);
      await new Promise((resolve) => setTimeout(resolve, 900));
      Object.assign(update, { status: "downloaded" });
      fixture.racpHost.observeEvent(IPC.event.updatesState, update);
      return { ...update };
    },
    [IPC.invoke.storageGet]: () => ({ dataPath: "/data/pi", browserPath: "/data/pi", managed: true, cacheBytes: storage.cacheBytes, pendingPath: null, lastError: null, backupPaths: [] }),
    // The computer restarts: every connection drops, and the cache is gone afterwards.
    [IPC.invoke.storageClearCache]: () => { setTimeout(() => { storage.cacheBytes = 0; void fixture.racpHost.closeDevice(`lan:${device}`, { revoked: false }); }, 500); },
    [IPC.invoke.browserCookiesStatus]: () => ({ supported: true, profiles: [{ id: "Default", name: "Personal" }] }),
    [IPC.invoke.computerCapabilities]: () => ({ platform: "darwin", backend: "macos-ax", fidelity: "full", accessibility: "granted", applicationAccessibility: "granted", capture: "granted" }),
    [IPC.invoke.computerGrantDescribe]: () => ({ grant: computer.grant }),
    [IPC.invoke.computerGrantRevoke]: () => { computer.grant = null; return { revoked: true }; },
    [IPC.invoke.configSyncGetState]: () => ({ ...sync }),
    [IPC.invoke.configSyncListHistory]: () => [],
    [IPC.invoke.configSyncMapProject]: () => { sync.pendingApprovals = []; return { ...sync }; },
    [IPC.invoke.configSyncSyncNow]: () => { sync.lastSuccessAt = "2026-12-01T00:00:00Z"; return { ...sync }; },
    [IPC.invoke.configSyncPause]: ({ paused }) => Object.assign(sync, { paused, status: paused ? "paused" : "upToDate" }),
    [IPC.invoke.remoteHostList]: () => ({ hosts: structuredClone(hosts) }),
    [IPC.invoke.remoteHostPair]: ({ url, label }) => { const host = { hostKey: "new", label, url, connected: true, status: "connected", transport: "direct" }; hosts.push(host); return { host }; },
    [IPC.invoke.scheduledList]: () => ({ tasks: structuredClone(tasks) }),
    [IPC.invoke.scheduledListRuns]: () => ({ runs: structuredClone(runs) }),
    [IPC.invoke.scheduledCreate]: (input) => { const task = { ...tasks[0], ...input, id: `task-${tasks.length + 1}` }; tasks.push(task); return { task }; },
    [IPC.invoke.scheduledUpdate]: ({ id, ...input }) => ({ task: Object.assign(tasks.find((task) => task.id === id), input) }),
    [IPC.invoke.scheduledExecute]: (id) => { runs.unshift({ ...runs[0], id: "run-2", taskId: id, status: "running", startedAt: "2026-12-02T09:00:00Z", endedAt: null }); return { sessionId: "s-a1" }; },
    [IPC.invoke.pluginSettingsGet]: (id) => ({ settings: structuredClone(plugins.find((plugin) => plugin.id === id).settings) }),
    [IPC.invoke.pluginSettingsSet]: ({ id, settings: next }) => {
      const { settings: saved } = plugins.find((plugin) => plugin.id === id);
      for (const setting of saved) if (setting.key in next) setting.value = next[setting.key];
      return { settings: structuredClone(saved) };
    },
    [IPC.invoke.marketRefresh]: () => ({ pluginCount: 1 }),
    [IPC.invoke.marketBrowse]: () => ({ plugins: [listing], total: 1, page: 1, pageSize: 24, pageCount: 1, sort: "popular", categories: [{ id: "tools", name: "Tools", count: 1 }], source: "remote", providerId: "x", sourceUrl: "https://market.example" }),
    [IPC.invoke.marketGetDetail]: () => ({ plugin: { ...listing, permissions: listing.permissionSummary, readmeMarkdown: "# Notes\n\nA readme.", versions: [{ version: "2.0.0", publishedAt: "2026-01-01", shasum: "a".repeat(64), url: "https://market.example/x", sizeBytes: 2048, permissions: listing.permissionSummary }] } }),
    [IPC.invoke.marketReviewSummaries]: () => ({ summaries: {} }),
    [IPC.invoke.marketReviewTickers]: () => ({ tickers: {} }),
    [IPC.invoke.marketCheckUpdates]: () => ({ updates: [], plugins: structuredClone(plugins) }),
    // The first install is stopped by the user, the second one finishes.
    [IPC.invoke.marketInstall]: async ({ id }) => {
      installs(id, { receivedBytes: 40, totalBytes: 100 });
      const first = channels(received, IPC.invoke.marketInstall).length === 1;
      if (first) {
        await new Promise((resolve) => { release = resolve; });
        throw new Error("PLUGIN_CANCELLED: the install was cancelled");
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const plugin = { id, name: listing.name, version: "2.0.0", enabled: true, source: "market", permissions: listing.permissionSummary };
      plugins.push(plugin);
      return { result: { plugin, upgraded: false, permissionDiff: [] } };
    },
    [IPC.invoke.marketCancelInstall]: ({ id }) => { release(); return { cancelled: true, id }; },
    [IPC.invoke.agentInstructionsGet]: () => ({ global: instructions }),
    [IPC.invoke.agentInstructionsSave]: ({ content }) => ({ file: Object.assign(instructions, { content }) }),
  }, received);
  await prepare?.({ settings, computer, fixture });
  const { id: device, page } = await fixture.pair("Browser", roles);
  const [name, value] = page.cookie().split("=");
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "webui-settings-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const { writeFileSync } = require("node:fs");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.commandLine.appendSwitch("lang", "en-US");
for (const name of ["use-fake-device-for-media-stream", "use-fake-ui-for-media-stream"]) app.commandLine.appendSwitch(name);
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: ${width}, height: ${height}, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const { webContents } = window;
  const problems = [];
  webContents.on("console-message", (event) => { if (event.level === "error" || /Content Security Policy/.test(event.message)) problems.push(event.message); });
  try {
    await webContents.session.cookies.set({ url: ${JSON.stringify(fixture.origin)}, name: ${JSON.stringify(name)}, value: ${JSON.stringify(value)}, httpOnly: true, sameSite: "strict" });
    await window.loadURL(${JSON.stringify(`${fixture.origin}/settings.html`)});
    let shot = 0;
    const steps = ${JSON.stringify(script)};
    const results = [];
    for (const step of steps) {
      const loaded = step.reloads && new Promise((resolve) => webContents.once("did-finish-load", resolve));
      results.push(await webContents.executeJavaScript("(async () => {" + ${JSON.stringify(helpers)} + (step.reloads ?? step) + "})()"));
      await loaded;
      const directory = process.env.WEBUI_SHOTS;
      if (directory) writeFileSync(path.join(directory, "settings-${width}-" + ++shot + ".png"), (await webContents.capturePage()).toPNG());
    }
    process.stdout.write("RESULT " + JSON.stringify({ results, problems }) + "\\n");
    app.exit(0);
  } catch (error) {
    process.stderr.write(String(error && error.stack || error) + "\\n" + problems.join("\\n") + "\\n");
    app.exit(1);
  }
});
`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(resolveElectronBinary().electronBinary, [join(temp, "main.cjs")], { env, signal: t.signal });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [exitCode] = await once(child, "close");
  assert.equal(exitCode, 0, stderr);
  return { groups, sync, hosts, computer, tasks, uploaded, mcp, instructions, plugins, ...JSON.parse(stdout.split("\n").find((entry) => entry.startsWith("RESULT ")).slice(7)), received, settings, fixture };
}

const channels = (received, channel) => received.filter(([name]) => name === channel).map(([, args]) => args[0]);

for (const [width, height] of [[390, 844], [1280, 800]]) {
  test(`an owner manages services and settings in a ${width}px browser`, { timeout: 90_000 }, async (t) => {
    const { results, problems, received, settings } = await open(t, [
      `await wait(() => /Local AI/.test(document.querySelector(".settings-content")?.innerText ?? ""), "the service list");
       return { tabs: document.querySelectorAll(".settings-nav-item").length, overflow: overflow() };`,
      `document.querySelector(".model-provider-row").click();
       const dialog = await wait(() => document.querySelector('[role="dialog"]'), "the service dialog");
       await new Promise((resolve) => setTimeout(resolve, 500)); settled();
       const rect = dialog.getBoundingClientRect();
       return { fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight, overflow: overflow() };`,
      `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
       await wait(() => !document.querySelector('[role="dialog"]'), "the dialog to close");
       await tab("Conversation");
       const control = await wait(() => document.querySelector('.settings-content [role="switch"]'), "a switch");
       const before = control.getAttribute("aria-checked");
       control.click();
       await wait(() => document.querySelector('.settings-content [role="switch"]').getAttribute("aria-checked") !== before, "the saved switch");
       return { overflow: overflow(), covered: covered() };`,
      `await tab("Behavior"); await new Promise((resolve) => setTimeout(resolve, 600)); return { overflow: overflow(), covered: covered(), text: document.querySelector(".settings-content").innerText.slice(0, 1500) };`,
    ], { width, height });
    assert.deepEqual(problems, [], "no script error and no blocked resource");
    assert.equal(results[0].tabs, 12);
    assert.equal(channels(received, IPC.invoke.sessionList).length, 0, "opening Settings does not read every conversation");
    for (const { overflow } of results) assert.ok(overflow <= 0, `no sideways scroll: ${overflow}`);
    assert.deepEqual([results[2].covered, results[3].covered], [[], []], "no control covers its title");
    assert.ok(results[1].fits, "the service dialog opens inside the window");
    assert.match(results[3].text, /Permission mode/);
    assert.doesNotMatch(results[3].text, /CAPABILITY_UNAVAILABLE/, "what a browser cannot do is not shown");
    const writes = channels(received, IPC.invoke.settingsSet);
    assert.equal(writes.length, 1);
    assert.equal(Object.keys(writes[0]).length, 1, `one changed field: ${JSON.stringify(writes[0])}`);
    assert.equal(settings.theme, "dark");
  });
}

test("an owner manages MCP servers, skills, subagents and instructions from a phone", { timeout: 90_000 }, async (t) => {
  const page = (name, text) => `await tab(${JSON.stringify(name)}); await wait(() => document.querySelector(".settings-content").innerText.includes(${JSON.stringify(text)}), ${JSON.stringify(text)});
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { overflow: overflow(), covered: covered(), shown: activeTabShown(), text: document.body.innerText };`;
  const { results, problems, received, mcp, instructions } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); ${page("MCP", "Docs")}`,
    `document.querySelector('.settings-content [aria-label*="Docs" i][aria-label*="edit" i]').click();
     const dialog = await wait(() => document.querySelector('[role="dialog"]'), "the server editor");
     await new Promise((resolve) => setTimeout(resolve, 400)); settled();
     const rect = dialog.getBoundingClientRect();
     const values = [...dialog.querySelectorAll("input, textarea")].map((field) => field.value).join("|");
     const save = [...dialog.querySelectorAll("button")].find((button) => /^save/i.test(button.innerText.trim()));
     return { overflow: overflow(), fits: rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight, values, save: !!save, text: dialog.innerText };`,
    `[...document.querySelectorAll('[role="dialog"] button')].find((button) => /^save/i.test(button.innerText.trim())).click();
     await wait(() => !document.querySelector('[role="dialog"]'), "the editor to save"); ${page("Skills", "Review")}`,
    page("Subagents", "scout"),
    `await tab("Instructions");
     const editor = await wait(() => { const area = document.querySelector(".settings-instruction-editor"); return area?.value === "Be brief." && area; }, "the instructions");
     Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, "Be kind.");
     editor.dispatchEvent(new Event("input", { bubbles: true }));
     const save = await wait(() => [...document.querySelectorAll(".settings-panel-actions button")].find((button) => !button.disabled), "Save");
     save.click(); await wait(() => save.disabled, "the save"); return { overflow: overflow(), covered: covered(), text: document.body.innerText };`,
  ]);
  assert.deepEqual(problems, []);
  for (const { overflow, covered = [], shown = true, text } of results) {
    assert.equal(shown, true, "the current destination is on screen");
    assert.ok(overflow <= 0, `no sideways scroll: ${overflow}`);
    assert.deepEqual(covered, []);
    assert.doesNotMatch(text, /only available on the computer|mcp-secret-value|Reveal|file manager/i);
  }
  assert.ok(results[1].fits, "the server editor fits the phone");
  assert.doesNotMatch(results[1].values, /mcp-secret-value/);
  assert.match(results[0].text, /Alpha/, "a project can be chosen");
  assert.equal(channels(received, IPC.invoke.mcpUpsert).length, 1);
  assert.equal(mcp.headers["X-Key"], "mcp-secret-value", "saving without touching the key keeps it");
  assert.equal(instructions.content, "Be kind.");
  assert.equal(channels(received, IPC.invoke.agentInstructionsSave).length, 1);
});

test("a phone signs in to an MCP server by pasting the last address", { timeout: 60_000 }, async (t) => {
  const paste = (state) => `
    const field = await wait(() => document.querySelector(".oauth-answer input"), "the paste field");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, "http://127.0.0.1:5000/callback?code=abc&state=${state}");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(() => !document.querySelector(".oauth-answer button[type=submit]").disabled, "Submit");
    document.querySelector(".oauth-answer button[type=submit]").click();`;
  const { results, problems, received } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); await tab("MCP");
     const authorize = await wait(() => document.querySelector(".settings-icon-button.is-action-highlight"), "the authorize button");
     authorize.click();
     await wait(() => document.querySelector(".oauth-answer input"), "the paste field");
     const rect = document.querySelector('[role="dialog"]').getBoundingClientRect();
     return { text: document.querySelector('[role="dialog"]').innerText, link: document.querySelector(".oauth-link").href, overflow: overflow(), fits: rect.left >= 0 && rect.right <= innerWidth };`,
    `${paste("wrong")} await wait(() => /does not belong/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), "the refusal"); return true;`,
    `${paste("right")} await wait(() => !document.querySelector('[role="dialog"]'), "the finished sign-in"); return true;`,
  ]);
  assert.deepEqual(problems, []);
  assert.equal(results[0].link, "https://auth.example/authorize");
  assert.match(results[0].text, /copy its address/);
  assert.ok(results[0].fits && results[0].overflow <= 0);
  assert.equal(channels(received, IPC.invoke.mcpOauthStart)[0].openBrowser, false);
});

test("an owner configures and installs plugins from a phone", { timeout: 90_000 }, async (t) => {
  const fits = `(() => { settled(); const rect = [...document.querySelectorAll('[role="dialog"]')].at(-1).getBoundingClientRect(); return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight; })()`;
  const seen = `return { overflow: overflow(), text: document.documentElement.innerText, fits: document.querySelector('[role="dialog"]') ? ${fits} : true };`;
  const settle = "await new Promise((resolve) => setTimeout(resolve, 400));";
  const press = (label, scope = "document") => `(await wait(() => [...${scope}.querySelectorAll("button")].find((button) => new RegExp(${JSON.stringify(label)}, "i").test(button.innerText.trim()) && !button.disabled), ${JSON.stringify(label)})).click();`;
  const install = `await wait(() => document.querySelector(".plugins-card"), "the marketplace"); ${press("^Install$", 'document.querySelector(".plugins-card")')}
    await wait(() => document.querySelector(".plugins-perm-list, .plugins-modal"), "the permission review");`;
  const { results, problems, received, plugins } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); document.querySelector('a[href="#plugins"]').click();
     await wait(() => document.querySelector(".plugins-row"), "the installed plugins"); ${settle} ${seen}`,
    `document.querySelector(".plugins-header-menu").click(); await wait(() => document.querySelector('[role="menuitem"]'), "the menu");
     const actions = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.dataset.action);
     document.querySelector(".plugins-header-menu").click(); await wait(() => !document.querySelector('[role="menuitem"]'), "the menu to close");
     document.querySelector('.plugins-row [aria-label*="settings" i]').click();
     const dialog = await wait(() => document.querySelector('[role="dialog"]'), "the plugin settings"); ${settle}
     const values = [...dialog.querySelectorAll("input")].map((field) => field.value);
     return { actions, values, overflow: overflow(), text: dialog.innerText, fits: ${fits} };`,
    `const field = document.querySelector('[role="dialog"] input[type=number]');
     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, "9"); field.dispatchEvent(new Event("input", { bubbles: true }));
     ${press("^Save", `document.querySelector('[role="dialog"]')`)} await wait(() => !document.querySelector('[role="dialog"]'), "the save");
     document.querySelector("#plugins-tab-market").click(); await wait(() => document.querySelector(".plugins-card"), "the marketplace"); ${settle} ${seen}`,
    `document.querySelector(".plugins-card-hit").click(); await wait(() => document.querySelector(".plugins-readme"), "the detail"); ${settle} ${seen}`,
    `document.querySelector(".plugins-sheet-head button").click(); await wait(() => !document.querySelector(".plugins-sheet"), "the detail to close"); ${install} ${settle} ${seen}`,
    `${press("install", `document.querySelector('[role="dialog"]')`)}
     await wait(() => document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "40", "the progress"); ${seen}`,
    `${press("cancel", `document.querySelector(".plugins-install-modal")`)} await wait(() => !document.querySelector('[role="dialog"]'), "the stopped install"); ${seen}`,
    `${install} ${press("install", `document.querySelector('[role="dialog"]')`)}
     await wait(() => /installed/i.test(document.querySelector(".plugins-install-outcome.is-success")?.innerText ?? ""), "the finished install");
     await wait(() => document.querySelector("#plugins-tab-installed").innerText.includes("2"), "the new plugin"); ${seen}`,
  ]);
  assert.deepEqual(problems, []);
  for (const [index, { overflow, fits, text }] of results.entries()) {
    assert.ok(overflow <= 0, `no sideways scroll in step ${index + 1}: ${overflow}`);
    assert.ok(fits, `the dialog fits the phone in step ${index + 1}`);
    assert.doesNotMatch(text, /only available on the computer|plugin-secret-value|Open panel/i);
  }
  assert.deepEqual(results[1].actions, ["checkUpdates", "applyAutoUpdates", "installPackage"], "nothing that needs the computer's folders");
  assert.deepEqual(results[1].values, ["********", "5"]);
  assert.deepEqual(plugins[0].settings.map(({ value }) => value), ["plugin-secret-value", 9], "saving without touching the key keeps it");
  const requests = channels(received, IPC.invoke.marketInstall);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].grantedPermissions.toSorted(), ["fs.read", "net.fetch"], "what the phone's user accepted");
  assert.match(results[4].text, /Enable automatic updates/, "the switch says what it does");
  assert.doesNotMatch(results[6].text, /failed/i, "stopping is not a failure");
});

test("an owner creates, runs and pauses a scheduled task from a phone", { timeout: 60_000 }, async (t) => {
  const press = (label) => `(await wait(() => [...document.querySelectorAll(".scheduled-frame button")].find((button) => new RegExp(${JSON.stringify(label)}, "i").test(button.innerText.trim()) && !button.disabled), ${JSON.stringify(label)})).click();`;
  const type = (selector, text) => `{ const field = await wait(() => document.querySelector(${JSON.stringify(selector)}), ${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, ${JSON.stringify(text)}); field.dispatchEvent(new Event("input", { bubbles: true })); }`;
  const seen = "await new Promise((resolve) => setTimeout(resolve, 300)); return { overflow: overflow(), text: document.documentElement.innerText };";
  const { results, problems, received, tasks } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); document.querySelector('a[href="#scheduled"]').click();
     await wait(() => document.querySelector(".scheduled-detail"), "the task"); await wait(() => document.querySelector(".scheduled-transcript, .scheduled-content .scheduled-hint"), "the run"); ${seen}`,
    `${press("run now")} await wait(() => document.querySelectorAll(".scheduled-run").length === 2, "the new run"); ${seen}`,
    `${press("^pause$")} await wait(() => /resume/i.test(document.querySelector(".scheduled-detail-actions").innerText), "the pause"); ${seen}`,
    `${press("create")} ${type(".dest-create input", "Weekly report")} ${type(".scheduled-instruction-input", "Summarise the week")} ${seen}`,
    `document.querySelector('.dest-create button[type="submit"]').click(); await wait(() => !document.querySelector(".dest-create") && document.documentElement.innerText.includes("Weekly report"), "the new task"); ${seen}`,
    // Following the link would end this script with its page.
    `const target = new Promise((resolve) => navigation.addEventListener("navigate", (event) => { event.preventDefault(); resolve(event.destination.url); }, { once: true }));
     (await wait(() => document.querySelector(".scheduled-run .scheduled-icon-btn"), "the run's link")).click();
     return { overflow: 0, target: await target, text: "" };`,
  ]);
  assert.deepEqual(problems, []);
  for (const [index, { overflow, text }] of results.entries()) {
    assert.ok(overflow <= 0, `no sideways scroll in step ${index + 1}: ${overflow}`);
    assert.doesNotMatch(text, /only available on the computer/i);
  }
  assert.equal(new URL(results[5].target).pathname + new URL(results[5].target).hash, "/#/s/s-a1", "a run opens as a conversation");
  assert.equal(tasks[0].enabled, false);
  assert.deepEqual([tasks[1].title, tasks[1].prompt, tasks[1].workspacePath, tasks[1].permissionMode], ["Weekly report", "Summarise the week", "/work/a", "ask"]);
  assert.equal(channels(received, IPC.invoke.scheduledExecute).length, 1);
});

test("an owner updates the computer and clears its cache from a phone", { timeout: 60_000 }, async (t) => {
  const seen = "await new Promise((resolve) => setTimeout(resolve, 300)); return { overflow: overflow(), covered: covered(), text: document.documentElement.innerText };";
  const press = (label) => `(await wait(() => [...document.querySelectorAll(".settings-content button")].find((button) => new RegExp(${JSON.stringify(label)}, "i").test(button.innerText.trim()) && !button.disabled), ${JSON.stringify(label)})).click();`;
  const { results, problems, received } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); await tab("Info"); await wait(() => document.querySelector(".about-update-panel"), "updates"); ${seen}`,
    `${press("check")} ${press("^download")} await wait(() => document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "40", "the progress"); ${seen}`,
    `await wait(() => /restart/i.test(document.querySelector(".about-update-actions").innerText), "the finished download"); ${seen}`,
    `await tab("System"); await wait(() => document.querySelector(".settings-content").innerText.includes("5 MiB"), "the storage"); ${seen}`,
    { reloads: `${press("^clear cache")} ${press("restart")} return { overflow: 0, covered: [], text: "" };` },
    `await wait(() => document.querySelector(".model-provider-row"), "the reloaded page"); await tab("System"); await wait(() => /\\b0 B\\b/.test(document.querySelector(".settings-content").innerText), "the empty cache"); ${seen}`,
  ]);
  assert.deepEqual(problems.filter((problem) => !/WebSocket/.test(problem)), []);
  for (const [index, { overflow, covered, text }] of results.entries()) {
    assert.ok(overflow <= 0, `no sideways scroll in step ${index + 1}: ${overflow}`);
    assert.deepEqual(covered, [], `step ${index + 1}`);
    assert.doesNotMatch(text, /only available on the computer|Choose location|Developer|Open logs|LAN WebUI/i);
  }
  assert.match(results[0].text, /1\.2\.3/);
  assert.match(results[3].text, /Personal/);
  assert.equal(channels(received, IPC.invoke.storageClearCache).length, 1);
});

test("a phone sees the agent operating the computer and stops it", { timeout: 60_000 }, async (t) => {
  const interrupted = [];
  const { results, problems, received, computer } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); const live = await wait(() => document.querySelector(".computer-use-indicator"), "the indicator");
     await tab("Behavior"); await wait(() => document.querySelector(".settings-content").innerText.includes("macos-ax"), "the settings");
     return { overflow: overflow(), covered: covered(), text: live.innerText };`,
    `document.querySelector(".computer-use-indicator button").click(); await wait(() => !document.querySelector(".computer-use-indicator"), "the stop"); await new Promise((resolve) => setTimeout(resolve, 200)); return { overflow: overflow(), covered: covered(), text: "" };`,
  ], { prepare({ settings, computer: state, fixture: { activeTurns, bridge } }) {
    settings.computerUse = { enabled: true };
    activeTurns.set("s-a1", "turn-live");
    bridge.agentHost.interruptTurn = async (principal, turnId) => { interrupted.push(turnId); return { id: turnId }; };
    state.grant = { state: "active", targetLabel: "Mail", sessionId: "s-a1", remainingBudget: 12, capture: "a11y-only" };
  } });
  assert.deepEqual(problems, []);
  for (const { overflow, covered } of results) { assert.ok(overflow <= 0); assert.deepEqual(covered, []); }
  assert.match(results[0].text, /Mail/);
  assert.equal(computer.grant, null);
  assert.equal(channels(received, IPC.invoke.computerGrantRevoke).length, 1);
  assert.deepEqual(interrupted, ["turn-live"], "the turn cannot ask for another grant");
});

test("paired Settings loads Traditional Chinese WebUI and remote host actions together", { timeout: 60_000 }, async (t) => {
  const { results, problems } = await open(t, [
    `await wait(() => document.querySelector(".settings-nav-item"), "Settings");
     await tab(${JSON.stringify(zhTW.settings.remoteHosts.title)});
     await wait(() => document.querySelector(".settings-remote-host-card-actions button"), "remote host actions");
     return { language: document.documentElement.lang, back: document.querySelector(".webui-settings-back").textContent,
       actions: [...document.querySelectorAll(".settings-remote-host-card-actions button")].map(button => button.textContent.trim()) };`,
  ], { prepare: ({ settings }) => { settings.language = "zh-TW"; } });
  assert.deepEqual(problems, []);
  assert.equal(results[0].language, "zh-TW");
  assert.equal(results[0].back, zhTW.lan.web.back);
  assert.ok(results[0].actions.includes(zhTW.remote.reconnect));
});

test("an owner manages sync and remote hosts from a phone", { timeout: 60_000 }, async (t) => {
  const seen = "await new Promise((resolve) => setTimeout(resolve, 300)); return { overflow: overflow(), covered: covered(), text: document.documentElement.innerText };";
  const type = (label, text) => `{ const field = await wait(() => [...document.querySelectorAll('[role="dialog"] form:not([hidden]) input')].find((input) => new RegExp(${JSON.stringify(label)}, "i").test(input.getAttribute("aria-label"))), ${JSON.stringify(label)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ${JSON.stringify(text)}); field.dispatchEvent(new Event("input", { bubbles: true })); }`;
  const { results, problems, received, hosts, fixture } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); await tab("Cloud sync"); await wait(() => document.querySelector(".settings-content").innerText.includes("Docs server"), "the sync state"); ${seen}`,
    `(await wait(() => [...document.querySelectorAll(".settings-content button")].find((button) => /^sync now/i.test(button.innerText.trim()) && !button.disabled), "Sync now")).click(); ${seen}`,
    `[...document.querySelectorAll(".settings-content button")].find((button) => /^map folder/i.test(button.innerText.trim())).click();
     (await wait(() => [...document.querySelectorAll(".remote-folder-dialog button")].find((button) => /use this folder/i.test(button.innerText) && !button.disabled), "a folder")).click();
     await wait(() => !document.querySelector(".settings-content").innerText.includes("Docs server"), "the mapping"); ${seen}`,
    `await tab("Remote hosts"); await wait(() => document.querySelector(".settings-content").innerText.includes("Build box"), "the hosts"); ${seen}`,
    `document.getElementById("remote-host-add-ssh").click(); await wait(() => document.querySelector('[role="dialog"]'), "the SSH form"); await new Promise((resolve) => setTimeout(resolve, 300)); settled();
     const rect = document.querySelector('[role="dialog"]').getBoundingClientRect(); const chooser = !!document.querySelector('[role="dialog"] form:not([hidden]) input[type=file]');
     document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await wait(() => !document.querySelector('[role="dialog"]'), "the form to close");
     return { overflow: overflow(), covered: covered(), text: "", chooser, fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight };`,
    `document.getElementById("remote-host-add-pair").click(); ${type("name|label", "Lab")} ${type("url|address", "aiuo://pair#code")} (await wait(() => document.querySelector('[role="dialog"] form:not([hidden]) button[type=submit]:not(:disabled)'), "Pair")).click();
     await wait(() => !document.querySelector('[role="dialog"]') && document.querySelector(".settings-content").innerText.includes("Lab"), "the new host"); ${seen}`,
  ]);
  assert.deepEqual(problems, []);
  for (const [index, { overflow, covered, text }] of results.entries()) {
    assert.ok(overflow <= 0, `no sideways scroll in step ${index + 1}: ${overflow}`);
    assert.deepEqual(covered, [], `step ${index + 1}`);
    assert.doesNotMatch(text, /only available on the computer|New project/i);
  }
  assert.deepEqual([results[4].fits, results[4].chooser], [true, false], "the form fits, and a key file is not chosen on the phone");
  assert.equal(channels(received, IPC.invoke.configSyncSyncNow).length, 1);
  assert.deepEqual(channels(received, IPC.invoke.configSyncMapProject), [{ logicalId: "m", path: fixture.dataDir, paths: [fixture.dataDir] }]);
  assert.equal(hosts.at(-1).label, "Lab");
  assert.match(results[3].text, /\bReconnect\b/, "copy, not its key");
  assert.match(results[0].text, /Map (local )?folder/i, "a project can be mapped from here");
});

test("an owner adds, clones, instructs and deletes projects from a phone", { timeout: 60_000 }, async (t) => {
  const seen = "await new Promise((resolve) => setTimeout(resolve, 300)); return { overflow: overflow(), covered: covered(), text: document.documentElement.innerText };";
  const within = (scope, label) => `(await wait(() => [...document.querySelectorAll(${JSON.stringify(scope)} + " button")].find((button) => new RegExp(${JSON.stringify(label)}, "i").test(button.innerText.trim()) && !button.disabled), ${JSON.stringify(label)})).click();`;
  const choose = `await wait(() => document.querySelector(".remote-folder-dialog-entry"), "the computer's folders"); [...document.querySelectorAll(".remote-folder-dialog-entry")].find((entry) => entry.innerText.trim() === "code").click();
    await wait(() => /code$/.test(document.querySelector(".remote-project-browser-path")?.title ?? ""), "the opened folder");`;
  const { results, problems, received, groups, fixture } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); await tab("Projects"); await wait(() => document.querySelector(".settings-content").innerText.includes("Alpha"), "the projects"); ${seen}`,
    `${within(".settings-content", "add folder")} ${choose} settled(); const rect = document.querySelector(".remote-folder-dialog").getBoundingClientRect();
     return { overflow: overflow(), covered: covered(), text: "", fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight };`,
    `${within(".remote-folder-dialog", "use")} await wait(() => document.querySelectorAll(".webui-project-actions").length === 2, "the new project");
     const field = document.querySelector(".webui-project-clone input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, "https://git.example/tool.git"); field.dispatchEvent(new Event("input", { bubbles: true }));
     ${within(".webui-project-clone", "clone")} ${choose} ${within(".remote-folder-dialog", "use")} await wait(() => document.querySelectorAll(".webui-project-actions").length === 3, "the clone"); ${seen}`,
    `${within(".webui-project-actions", "instructions")} const editor = await wait(() => { const area = document.querySelector(".project-instructions-dialog-editor"); return area?.value === "Use tabs." && area; }, "the instructions");
     Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, "Use spaces."); editor.dispatchEvent(new Event("input", { bubbles: true }));
     ${within(".project-instructions-dialog", "^save")} await wait(() => document.documentElement.innerText.includes("saved"), "the save"); ${within(".project-instructions-dialog", "cancel")} ${seen}`,
    `${within(".webui-project-actions", "delete")} ${within(".project-delete-dialog", "^delete")} await wait(() => document.querySelectorAll(".webui-project-actions").length === 2 && !document.querySelector(".project-delete-dialog"), "the deletion"); ${seen}`,
  ], { async prepare({ fixture: { dataDir } }) { await mkdir(join(dataDir, "code")); } });
  assert.deepEqual(problems, []);
  for (const [index, { overflow, covered, text }] of results.entries()) {
    assert.ok(overflow <= 0, `no sideways scroll in step ${index + 1}: ${overflow}`);
    assert.deepEqual(covered, [], `step ${index + 1}`);
    assert.doesNotMatch(text, /only available on the computer/i);
  }
  assert.ok(results[1].fits, "the folder dialog fits the phone");
  assert.deepEqual(groups.map(({ primaryPath }) => primaryPath), [join(fixture.dataDir, "code"), join(fixture.dataDir, "code", "tool")]);
  assert.deepEqual(channels(received, IPC.invoke.projectGroupInstructionsSave), [{ groupId: "g", content: "Use spaces." }]);
});

test("a phone uploads a skill file and a plugin package over LAN HTTP without randomUUID", { timeout: 60_000 }, async (t) => {
  const { results, problems, uploaded } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); await tab("Skills");
     if (!window.lanHttp) throw new Error("Expected a browser without native randomUUID");
     const button = await wait(() => [...document.querySelectorAll(".settings-content button")].find((item) => /file/i.test(item.innerText)), "the import button");
     choose("review.md", "# Review"); button.click(); await toast("Uploaded");
     return { overflow: overflow(), text: document.documentElement.innerText };`,
    `document.querySelector('a[href="#plugins"]').click(); const menu = await wait(() => document.querySelector(".plugins-header-menu"), "the plugins page");
     const install = async () => { menu.click(); (await wait(() => document.querySelector('[data-action="installPackage"]'), "the action")).click(); };
     choose(null); await install(); await new Promise((resolve) => setTimeout(resolve, 300));
     const quiet = !/acme\.piplug|installed from/i.test(document.documentElement.innerText);
     choose("acme.piplug", "package"); await install(); await toast("acme.piplug");
     await new Promise((resolve) => setTimeout(resolve, 600)); return { quiet, overflow: overflow() };`,
  ], { lanHttp: true });
  assert.deepEqual(problems, []);
  assert.deepEqual(uploaded, ["# Review", "package"]);
  assert.ok(results[1].quiet, "choosing nothing installs nothing");
  for (const { overflow } of results) assert.ok(overflow <= 0);
});

test("a phone calls with its own microphone, is heard, hears the answer and hangs up", { timeout: 60_000 }, async (t) => {
  const liveVoice = remoteLiveVoice();
  const press = (label) => `(await wait(() => [...document.querySelectorAll(".webui-voice button")].find((button) => ${label}.test(button.innerText.trim()) && !button.disabled), "${label}")).click();`;
  const { results, problems } = await open(t, [
    `await wait(() => document.querySelector(".model-provider-row"), "the page"); location.hash = "#voice=s-a1";
     await wait(() => [...document.querySelectorAll(".webui-voice button")].some((button) => !button.disabled), "a call can start");
     const small = [...document.querySelectorAll(".webui-voice button")].filter((button) => button.getBoundingClientRect().height < 44).length;
     return { small, overflow: overflow(), text: document.querySelector(".webui-voice").innerText };`,
    `${press("/^Start/")} ${press("/^Unmute|^Turn on|microphone/i")} await wait(() => document.querySelector(".webui-voice-transcript")?.innerText.includes("I hear you"), "the answer");
     await new Promise((resolve) => setTimeout(resolve, 1500));
     return { overflow: overflow(), text: document.querySelector(".webui-voice").innerText, target: document.querySelector(".webui-voice-target").getAttribute("href") };`,
    `${press("/^(End|Hang)/i")} await wait(() => document.querySelector(".webui-voice").dataset.state === "idle", "the end"); await new Promise((resolve) => setTimeout(resolve, 300)); return { text: document.querySelector(".webui-voice").innerText };`,
  ], { liveVoice });
  assert.deepEqual(problems, []);
  assert.deepEqual([results[0].small, results[0].overflow > 0, results[1].overflow > 0], [0, false, false]);
  assert.equal(results[1].target, "/#/s/s-a1");
  assert.ok(liveVoice.state.heard > 24_000, `speech kept arriving: ${liveVoice.state.heard}`);
  for (const { text } of results) assert.doesNotMatch(text, /LIVE_|liveVoice\.|lan:/, "no failure and no bare key");
  assert.equal(liveVoice.service.hasActiveCall(), false);
  assert.deepEqual(liveVoice.state.closed, ["user-ended"]);
});

test("a device without Full control is told so and reads nothing", { timeout: 60_000 }, async (t) => {
  const { results, received } = await open(t, [
    `return (await wait(() => document.querySelector('[role="alert"]'), "the notice")).innerText;`,
  ], { roles: ["controller"] });
  assert.match(results[0], /Full control/);
  assert.deepEqual(received, []);
});
