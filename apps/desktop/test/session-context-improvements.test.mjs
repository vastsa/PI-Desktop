import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  IPC,
  KEYBOARD_SHORTCUTS,
  defaultKeybinding,
  keybindingsConflict,
} from "@pi-desktop/shared";
import { PLUGIN_VIEW_ACTIVATE, PLUGIN_VIEW_STANDBY_QUERY } from "../electron/shared/plugin-view-standby.ts";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

test("standby preload coalesces repeated polling invokes until activation", async () => {
  const listeners = new Map();
  const invokes = [];
  const mockElectron = `export const ipcRenderer = {
    once(ch, fn) { globalThis.__standbyListeners.set(ch, fn); },
    on() {},
    removeListener() {},
    invoke(ch, ...args) { globalThis.__standbyInvokes.push([ch, ...args]); return Promise.resolve({ ok: true, args }); },
    sendSync() { return undefined; },
  };`;
  globalThis.__standbyListeners = listeners;
  globalThis.__standbyInvokes = invokes;
  const origLocation = globalThis.location;
  globalThis.location = { search: `?${PLUGIN_VIEW_STANDBY_QUERY}=1` };
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "electron"
        ? { url: `data:text/javascript,${encodeURIComponent(mockElectron)}`, shortCircuit: true }
        : next(specifier, context);
    },
  });
  try {
    const { pluginViewTransport } = await import(`../electron/preload/plugin-view-standby.ts?test=${Date.now()}`);
    const p1 = pluginViewTransport.invoke("workspace.get", {});
    const p2 = pluginViewTransport.invoke("workspace.get", {});
    const p3 = pluginViewTransport.invoke("app.getAppearance", {});
    const p4 = pluginViewTransport.invoke("app.getAppearance", {});
    const circular = {};
    circular.self = circular;
    const p5 = pluginViewTransport.invoke("custom.circular", circular);
    assert.equal(invokes.length, 0, "standby holds invokes before activation");
    assert.equal(p1, p2, "duplicate workspace.get standby calls share one promise");
    assert.equal(p3, p4, "duplicate app.getAppearance standby calls share one promise");
    listeners.get(PLUGIN_VIEW_ACTIVATE)?.();
    await Promise.all([p1, p2, p3, p4, p5]);
    assert.equal(invokes.length, 3, "activation emits one IPC per distinct serializable channel/payload plus unserializable fallback");
  } finally {
    hook.deregister();
    delete globalThis.__standbyListeners;
    delete globalThis.__standbyInvokes;
    if (origLocation === undefined) delete globalThis.location;
    else globalThis.location = origLocation;
  }
});

test("plugin-host-process cancels contextCards.items with AbortSignal and frees hook slots", async (t) => {
  const mockElectron = "export const BrowserWindow=0,Menu=0,session=0,shell=0,systemPreferences=0,WebContentsView=0,ipcMain=0,contextBridge={},ipcRenderer={},webUtils={};";
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "electron"
        ? { url: `data:text/javascript,${mockElectron}`, shortCircuit: true }
        : next(specifier, context);
    },
  });
  const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
  const { createPluginContextCards } = await import("../electron/main/plugin-context-cards.ts");
  hook.deregister();

  const dir = mkdtempSync(join(tmpdir(), "pi-card-cancel-"));
  const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));
  let abortedCount = 0;
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
      return {
        postMessage: m => child.connected && child.send(m),
        onMessage: cb => child.on("message", cb),
        onExit: cb => child.on("exit", cb),
        kill: () => child.kill(),
      };
    },
    showToast: msg => { if (msg === "aborted") abortedCount++; },
  });
  t.after(async () => {
    await runtime.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  const folder = join(dir, "test.abortable");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id: "test.abortable", name: "test.abortable", main: "main.cjs", version: "1.0.0",
    permissions: ["ui.contextCards"],
    contributes: { contextCards: [{ id: "slow", title: "Slow" }] },
  }));
  writeFileSync(join(folder, "main.cjs"), `
    let mode = "block";
    exports.onContextCardItems = (input, opts) => {
      if (input.sessionId === "final") return [{ id: "ok", title: "Ready" }];
      return new Promise((resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          void pi.ui.showToast("aborted");
          reject(new Error("aborted"));
        }, { once: true });
      });
    };
  `);
  await runtime.loadFromPath(folder, ["ui.contextCards"]);

  let selected = { id: "s0", projectPath: "/repo" };
  const cards = createPluginContextCards({
    plugins: runtime,
    selection: () => selected,
    currentWorkspacePath: () => "/repo",
    pluginActiveInProject: () => true,
    locale: () => "en",
  });

  // Trigger 20 rapid switches (> MAX_PENDING_CARD_HOOKS = 16) and abort each before settling.
  for (let i = 0; i < 20; i++) {
    selected = { id: `s${i}`, projectPath: "/repo" };
    const p = cards.read(selected.id, () => true);
    await new Promise(r => setTimeout(r, 15));
    cards.selectionChanged();
    assert.deepEqual(await p, []);
  }
  await new Promise(r => setTimeout(r, 80));
  assert.ok(abortedCount >= 10, `expected AbortSignal notifications in child, got ${abortedCount}`);

  // Subsequent read must succeed immediately instead of failing with pendingCardHooks >= 16.
  selected = { id: "final", projectPath: "/repo" };
  const result = await cards.read("final", () => true);
  assert.equal(result.length, 1);
  assert.equal(result[0].items[0].title, "Ready");
});

test("plugin-context-cards suppresses pi.file-manager/history on isolated worktrees and workspace mismatch", async () => {
  const { createPluginContextCards } = await import("../electron/main/plugin-context-cards.ts");
  const called = [];
  const fmPlugin = {
    manifest: { id: "pi.file-manager", contributes: { contextCards: [{ id: "history", title: "Commit history" }] } },
    permissions: new Set(["ui.contextCards"]),
    ready: true, disposing: false, child: {}, runtimeId: "r1",
  };
  const otherPlugin = {
    manifest: { id: "test.other", contributes: { contextCards: [{ id: "tasks", title: "Tasks" }] } },
    permissions: new Set(["ui.contextCards"]),
    ready: true, disposing: false, child: {}, runtimeId: "r2",
  };
  let selected = { id: "s1", projectPath: "/proj-a", isolatedWorktree: true };
  let workspace = "/proj-a";
  const refreshes = [];
  const cards = createPluginContextCards({
    plugins: {
      listLoaded: () => [fmPlugin, otherPlugin],
      getLoaded: id => (id === "pi.file-manager" ? fmPlugin : otherPlugin),
      callContextCard: async (plugin, input) => {
        called.push(`${plugin.manifest.id}/${input.id}`);
        return [{ id: "row-1", title: "Item" }];
      },
    },
    selection: () => selected,
    currentWorkspacePath: () => workspace,
    pluginActiveInProject: () => true,
    locale: () => "en",
    sendRefresh: (sessionId, batch) => refreshes.push({ sessionId, batch }),
  });

  // Isolated worktree: pi.file-manager/history suppressed on both read and refresh; peer plugins still run.
  let groups = await cards.read("s1", () => true);
  assert.deepEqual(called, ["test.other/tasks"]);
  assert.deepEqual(groups.map(g => g.pluginId), ["test.other"]);
  cards.refresh(fmPlugin, "history", "s1");

  // Cross-project mismatch: pi.file-manager/history suppressed on both read and refresh.
  called.length = 0;
  selected = { id: "s2", projectPath: "/proj-b", isolatedWorktree: false };
  workspace = "/proj-a";
  cards.selectionChanged();
  groups = await cards.read("s2", () => true);
  assert.deepEqual(called, ["test.other/tasks"]);
  cards.refresh(fmPlugin, "history", "s2");
  await new Promise(r => setTimeout(r, 400));
  assert.equal(refreshes.length, 0, "suppressed cards do not emit refresh notifications");

  // Aligned non-worktree checkout (same canonical path, trailing slash stripped): both plugins run and refresh fires.
  called.length = 0;
  selected = { id: "s2", projectPath: "/proj-b/", isolatedWorktree: false };
  workspace = "/proj-b";
  cards.selectionChanged();
  groups = await cards.read("s2", () => true);
  assert.deepEqual(called.sort(), ["pi.file-manager/history", "test.other/tasks"]);
  assert.equal(groups.length, 2);
  cards.refresh(fmPlugin, "history", "s2");
  await new Promise(r => setTimeout(r, 400));
  assert.equal(refreshes.length, 1);
  assert.deepEqual(refreshes[0], { sessionId: "s2", batch: [{ pluginId: "pi.file-manager", id: "history" }] });

  // Case-sensitivity matches platform semantics (case-sensitive on Linux, insensitive on Windows/macOS).
  const { sameProjectPath } = await import("../electron/main/plugin-context-cards.ts");
  assert.equal(sameProjectPath("/repo/Foo", "/repo/foo", "linux"), false, "Linux keeps case-distinct directories separate");
  assert.equal(sameProjectPath("/repo/Foo/", "/repo/Foo", "linux"), true, "Linux strips trailing slash");
  assert.equal(sameProjectPath("C:\\Proj-B\\", "c:/proj-b", "win32"), true, "Windows folds case and normalizes separators");
  assert.equal(sameProjectPath("/Users/Me/App", "/users/me/app", "darwin"), true, "macOS folds case");
});

test("UpdateBanner calls all hooks unconditionally across null, visible, and dismissed transitions", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/components/UpdateBanner.tsx", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("export function UpdateBanner()"), source.indexOf("function bannerMessage("));
  const firstEarlyReturn = body.search(/return null;/);
  assert.ok(firstEarlyReturn > 0, "UpdateBanner has an early return");
  const afterEarlyReturn = body.slice(firstEarlyReturn);
  assert.doesNotMatch(
    afterEarlyReturn,
    /\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Reducer|Context)\s*\(/,
    "no React hook may be called after UpdateBanner's first early return",
  );
  // Also verify with a real React render-pass hook counter across state transitions.
  const { default: React } = await import("react");
  const snapshots = [
    null,
    { status: "downloaded", availableVersion: "2.0.0", mode: "automatic", dismissed: false },
    { status: "downloaded", availableVersion: "2.0.0", mode: "automatic", dismissed: true },
    { status: "available", availableVersion: "2.0.0", mode: "manual", manualReminder: true, dismissed: false },
    null,
  ];
  let current = snapshots[0];
  const mockUseUpdate = `export const useUpdateState = () => globalThis.__testUpdateSnapshot;`;
  const mockI18n = `export const useTranslation = () => ({ t: (k) => k });`;
  const mockApi = `export const api = { updatesInstall: async () => {}, updatesOpenReleases: async () => {}, updatesDismiss: async () => {} };`;
  const mockUi = `export const Button = (p) => null; export const TooltipButton = (p) => null;`;
  const mockIcons = `export const IconClose = () => null; export const IconCloudDown = () => null; export const IconExternal = () => null;`;
  const reactUrl = import.meta.resolve("react");
  const jsxRuntimeUrl = import.meta.resolve("react/jsx-runtime");
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "react") return { url: reactUrl, shortCircuit: true };
      if (specifier === "react/jsx-runtime") return { url: jsxRuntimeUrl, shortCircuit: true };
      if (specifier === "react-i18next") return { url: `data:text/javascript,${encodeURIComponent(mockI18n)}`, shortCircuit: true };
      if (specifier.endsWith("/hooks/use-update-state") || specifier === "../hooks/use-update-state") return { url: `data:text/javascript,${encodeURIComponent(mockUseUpdate)}`, shortCircuit: true };
      if (specifier.endsWith("/lib/api") || specifier === "../lib/api") return { url: `data:text/javascript,${encodeURIComponent(mockApi)}`, shortCircuit: true };
      if (specifier === "./ui") return { url: `data:text/javascript,${encodeURIComponent(mockUi)}`, shortCircuit: true };
      if (specifier === "./icons") return { url: `data:text/javascript,${encodeURIComponent(mockIcons)}`, shortCircuit: true };
      return next(specifier, context);
    },
  });
  const { transform } = await import("esbuild");
  const { code: compiled } = await transform(source, {
    loader: "tsx",
    format: "esm",
    jsx: "automatic",
    sourcefile: "UpdateBanner.tsx",
  });
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const origDispatcher = internals.H;
  const counts = [];
  const stateValues = new Map();
  try {
    const { UpdateBanner } = await import(`data:text/javascript,${encodeURIComponent(compiled)}`);
    for (const snap of snapshots) {
      current = snap;
      globalThis.__testUpdateSnapshot = current;
      let count = 0;
      const makeSlot = (init) => {
        const idx = count++;
        if (!stateValues.has(idx)) stateValues.set(idx, typeof init === "function" ? init() : init);
        return [stateValues.get(idx), (nextVal) => { stateValues.set(idx, typeof nextVal === "function" ? nextVal(stateValues.get(idx)) : nextVal); }];
      };
      internals.H = {
        useState: (init) => makeSlot(init),
        useEffect: () => { count++; },
        useLayoutEffect: () => { count++; },
        useRef: (init) => { count++; return { current: init }; },
        useMemo: (fn) => { count++; return fn(); },
        useCallback: (fn) => { count++; return fn; },
      };
      UpdateBanner();
      counts.push(count);
    }
    assert.ok(counts.length === snapshots.length);
    assert.ok(counts.every(c => c === counts[0]), `hook count must stay constant across all UpdateBanner transitions, got ${JSON.stringify(counts)}`);
  } finally {
    internals.H = origDispatcher;
    hook.deregister();
    delete globalThis.__testUpdateSnapshot;
  }
});

test("stableContextRows ignores unrelated tools, streaming Bash updates, and delegate thinking frames", async () => {
  const { stableContextRows } = await import("../src/features/chat/context/context-rows.ts");
  const select = stableContextRows(state => state.messages);
  const base = [
    { id: "u1", role: "user", content: "hi" },
    { id: "bash1", role: "tool", toolName: "Bash", toolStatus: "running", content: "line 1" },
    { id: "read1", role: "tool", toolName: "Read", toolStatus: "success", content: "file" },
  ];
  const r0 = select({ messages: base });
  // Streaming Bash stdout chunk while running -> stable reference.
  const r1 = select({
    messages: [
      base[0],
      { id: "bash1", role: "tool", toolName: "Bash", toolStatus: "running", content: "line 1\nline 2" },
      { id: "read2", role: "tool", toolName: "Grep", toolStatus: "running", content: "match" },
      { id: "think1", role: "thinking", parentToolCallId: "call-1", content: "pondering" },
    ],
  });
  assert.equal(r1, r0, "running Bash chunks, Read/Grep tools, and delegate thinking keep reference stable");

  // Settling Bash tool -> new reference.
  const r2 = select({
    messages: [
      base[0],
      { id: "bash1", role: "tool", toolName: "Bash", toolStatus: "success", content: "done" },
    ],
  });
  assert.notEqual(r2, r0, "settled Bash tool updates reference");
});

test("context visibility handles idle empty composer, active draft, WorkPanel crowding, and maximize restore", async () => {
  const vis = await import("../src/features/chat/context/context-visibility.ts");
  // Mock DOM elements for canAutoRevealContext
  const makeDoc = (activeElement) => ({
    hidden: false,
    hasFocus: () => true,
    activeElement,
    querySelector: () => null,
  });
  const makeComposer = (value) => ({
    value,
    closest: (sel) => {
      if (sel.includes("textarea")) return { value, closest: (s) => (s === "[data-composer-dock]" ? {} : null) };
      if (sel === "[data-composer-dock]") return {};
      return null;
    },
  });
  // Actually use HTMLTextAreaElement-like check via textContent when instanceof HTMLTextAreaElement isn't defined in Node.
  const idleComposerEl = {
    textContent: "",
    closest(sel) {
      if (sel.includes("textarea")) return idleComposerEl;
      if (sel === "[data-composer-dock]") return {};
      return null;
    },
  };
  const draftComposerEl = {
    textContent: "work in progress",
    closest(sel) {
      if (sel.includes("textarea")) return draftComposerEl;
      if (sel === "[data-composer-dock]") return {};
      return null;
    },
  };
  const standaloneTextarea = {
    textContent: "",
    closest(sel) {
      if (sel.includes("textarea")) return standaloneTextarea;
      return null;
    },
  };
  const origTextarea = globalThis.HTMLTextAreaElement;
  const origInput = globalThis.HTMLInputElement;
  globalThis.HTMLTextAreaElement = class {};
  globalThis.HTMLInputElement = class {};
  try {
    vis.setLastComposerInputAtForTest(0);
    assert.equal(vis.canAutoRevealContext(makeDoc(idleComposerEl), { now: 5000 }), true, "idle empty composer allows auto-reveal");
    vis.setLastComposerInputAtForTest(4500);
    assert.equal(vis.canAutoRevealContext(makeDoc(idleComposerEl), { now: 5000 }), false, "recently typed empty composer suppresses auto-reveal");
    // A submitted prompt clears the editor without an input event; recent
    // typing must not suppress the post-submit auto-reveal.
    vis.forgetComposerTypingActivity();
    assert.equal(vis.canAutoRevealContext(makeDoc(idleComposerEl), { now: 5000 }), true, "submitting clears the recent typing idle guard");
    vis.setLastComposerInputAtForTest(0);
    assert.equal(vis.canAutoRevealContext(makeDoc(draftComposerEl), { now: 5000 }), false, "non-empty composer draft suppresses auto-reveal");
    assert.equal(vis.canAutoRevealContext(makeDoc(standaloneTextarea), { now: 5000 }), false, "standalone textarea suppresses auto-reveal");
    assert.equal(vis.canAutoRevealContext(makeDoc(null), { workPanelOpen: true, activeWorkPanelTabId: "review" }), false, "open Review tab suppresses auto-reveal");
    assert.equal(vis.canAutoRevealContext(makeDoc(null), { workPanelOpen: true, activeWorkPanelTabId: "files", pane: { clientWidth: 700 } }), false, "narrow pane with WorkPanel open suppresses auto-reveal");
    assert.equal(vis.canAutoRevealContext(makeDoc(null), { workPanelOpen: true, activeWorkPanelTabId: "files", pane: { clientWidth: 1100 } }), true, "wide pane with non-Review WorkPanel allows auto-reveal");
    assert.equal(vis.shouldAutoCollapseForWorkPanel({ clientWidth: 800 }), true);
    assert.equal(vis.shouldAutoCollapseForWorkPanel({ clientWidth: 1000 }), false);
  } finally {
    globalThis.HTMLTextAreaElement = origTextarea;
    globalThis.HTMLInputElement = origInput;
  }

  vis.rememberMaximizedOpen("s-max");
  assert.equal(vis.consumeMaximizedOpen("s-max"), true);
  assert.equal(vis.consumeMaximizedOpen("s-max"), false);
  vis.rememberManualClose("s-del");
  vis.rememberMaximizedOpen("s-del");
  vis.forgetSessionContextVisibility("s-del");
  assert.equal(vis.hasManualClose("s-del"), false);
  assert.equal(vis.consumeMaximizedOpen("s-del"), false);
  // Switching sessions or leaving chat invalidates every pending maximize
  // restore, so returning to an old session never reopens its card.
  vis.rememberMaximizedOpen("s-stale");
  vis.forgetMaximizedOpens();
  assert.equal(vis.consumeMaximizedOpen("s-stale"), false);
});

test("scheduleWorkPanelAutoCollapse measures post-open width and skips closed/cancelled panels", async () => {
  const { scheduleWorkPanelAutoCollapse } = await import("../src/features/chat/context/context-visibility.ts");
  const makeScheduler = () => {
    let nextId = 1;
    const queue = new Map();
    return {
      requestFrame: (cb) => { const id = nextId++; queue.set(id, cb); return id; },
      cancelFrame: (id) => { queue.delete(id); },
      flushOneTick: () => {
        const pending = [...queue.entries()];
        queue.clear();
        for (const [, cb] of pending) cb();
      },
      size: () => queue.size,
    };
  };

  // Scenario 1: pane is wide (1050px) before commit, shrinks to 720px after WorkPanel opens -> collapses.
  const pane = { clientWidth: 1050 };
  let open = true;
  let collapsed = 0;
  const s1 = makeScheduler();
  scheduleWorkPanelAutoCollapse({ pane, isWorkPanelOpen: () => open, onCollapse: () => { collapsed++; }, ...s1 });
  assert.equal(collapsed, 0, "does not read pre-open width synchronously");
  s1.flushOneTick();
  pane.clientWidth = 720;
  s1.flushOneTick();
  assert.equal(collapsed, 1, "collapses once post-open pane width drops below 860px");

  // Scenario 2: WorkPanel closes before deferred check runs -> must NOT collapse.
  pane.clientWidth = 720;
  open = false;
  collapsed = 0;
  const s2 = makeScheduler();
  scheduleWorkPanelAutoCollapse({ pane, isWorkPanelOpen: () => open, onCollapse: () => { collapsed++; }, ...s2 });
  s2.flushOneTick();
  s2.flushOneTick();
  assert.equal(collapsed, 0, "does not collapse when WorkPanel closed before check");

  // Scenario 3: cancelled before second frame -> cancels cleanly and never collapses.
  pane.clientWidth = 600;
  open = true;
  collapsed = 0;
  const s3 = makeScheduler();
  const cancel = scheduleWorkPanelAutoCollapse({ pane, isWorkPanelOpen: () => open, onCollapse: () => { collapsed++; }, ...s3 });
  s3.flushOneTick();
  cancel();
  assert.equal(s3.size(), 0, "cancelling clears queued inner frame");
  s3.flushOneTick();
  assert.equal(collapsed, 0, "cancelled check never collapses");
});

test("context-cache enforces LRU bound of 8 and forgets deleted sessions", async () => {
  const { readCachedContext, writeCachedContext, forgetCachedContext, clearCachedContext } =
    await import("../src/features/chat/context/context-cache.ts");
  clearCachedContext();
  for (let i = 0; i < 10; i++) {
    writeCachedContext(`s${i}`, { key: `k${i}`, git: { branch: `b${i}`, head: null } });
  }
  assert.equal(readCachedContext("s0", "k0"), undefined, "oldest evicted past cap 8");
  assert.equal(readCachedContext("s1", "k1"), undefined, "second oldest evicted past cap 8");
  assert.equal(readCachedContext("s2", "k2")?.git?.branch, "b2");
  assert.equal(readCachedContext("s9", "k9")?.git?.branch, "b9");
  forgetCachedContext("s9");
  assert.equal(readCachedContext("s9", "k9"), undefined);
  clearCachedContext();
});

test("context-card-resize clamps width, persists globally, ignores bare clicks, and releases capture", async () => {
  const {
    CONTEXT_CARD_MIN_WIDTH,
    CONTEXT_CARD_MAX_WIDTH,
    clampContextCardWidth,
    readSavedContextCardWidth,
    saveContextCardWidth,
    startContextCardResize,
  } = await import("../src/features/chat/context/context-card-resize.ts");
  assert.equal(clampContextCardWidth(100, 1200), CONTEXT_CARD_MIN_WIDTH);
  assert.equal(clampContextCardWidth(900, 1200), CONTEXT_CARD_MAX_WIDTH);
  assert.equal(clampContextCardWidth(480, 420), 396);
  const store = new Map();
  const listeners = new Map();
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const dataset = {};
  globalThis.document = { documentElement: { dataset } };
  globalThis.requestAnimationFrame = (cb) => { cb(0); return 1; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.window = {
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: k => store.delete(k),
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  try {
    assert.equal(readSavedContextCardWidth(), null);
    saveContextCardWidth(385.4);
    assert.equal(readSavedContextCardWidth(), 385);
    saveContextCardWidth(null);
    assert.equal(readSavedContextCardWidth(), null);

    // Bare click (< 2px delta): does not persist width and releases capture.
    const widths = [];
    const ends = [];
    let released = 0;
    startContextCardResize({
      startClientX: 500,
      startWidth: 320,
      paneWidth: 1200,
      rtl: false,
      onWidth: (w) => widths.push(w),
      onEnd: (w, cancelled) => ends.push({ w, cancelled }),
      releaseCapture: () => { released += 1; },
    });
    assert.equal(dataset.contextCardResizing, "true");
    listeners.get("pointermove")?.({ clientX: 499 });
    listeners.get("pointerup")?.({});
    assert.deepEqual(widths, []);
    assert.deepEqual(ends, [{ w: null, cancelled: true }]);
    assert.equal(released, 1);
    assert.equal(dataset.contextCardResizing, undefined);

    // Real drag (>= 2px): updates width, commits final width on pointerup, releases capture.
    widths.length = 0;
    ends.length = 0;
    startContextCardResize({
      startClientX: 500,
      startWidth: 320,
      paneWidth: 1200,
      rtl: false,
      onWidth: (w) => widths.push(w),
      onEnd: (w, cancelled) => ends.push({ w, cancelled }),
      releaseCapture: () => { released += 1; },
    });
    listeners.get("pointermove")?.({ clientX: 460 });
    listeners.get("pointerup")?.({});
    assert.deepEqual(widths, [360]);
    assert.deepEqual(ends, [{ w: 360, cancelled: false }]);
    assert.equal(released, 2);

    // Escape mid-drag cancels without committing and releases capture.
    ends.length = 0;
    startContextCardResize({
      startClientX: 500,
      startWidth: 320,
      paneWidth: 1200,
      rtl: false,
      onWidth: () => {},
      onEnd: (w, cancelled) => ends.push({ w, cancelled }),
      releaseCapture: () => { released += 1; },
    });
    listeners.get("pointermove")?.({ clientX: 450 });
    listeners.get("keydown")?.({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(ends, [{ w: null, cancelled: true }]);
    assert.equal(released, 3);
  } finally {
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
    if (origRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = origRaf;
    if (origCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = origCancelRaf;
  }
});

test("toggleSessionContext keyboard shortcut is registered without default conflicts", () => {
  const def = KEYBOARD_SHORTCUTS.find(s => s.id === "toggleSessionContext");
  assert.ok(def, "toggleSessionContext shortcut is defined");
  for (const platform of ["darwin", "win32", "linux"]) {
    const binding = defaultKeybinding(def, platform);
    for (const other of KEYBOARD_SHORTCUTS) {
      if (other.id === def.id) continue;
      assert.equal(
        keybindingsConflict(binding, defaultKeybinding(other, platform)),
        false,
        `${def.id} (${binding}) conflicts with ${other.id} on ${platform}`,
      );
    }
  }
});
