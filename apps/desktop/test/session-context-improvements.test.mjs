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
    assert.equal(invokes.length, 0, "standby holds invokes before activation");
    assert.equal(p1, p2, "duplicate workspace.get standby calls share one promise");
    assert.equal(p3, p4, "duplicate app.getAppearance standby calls share one promise");
    listeners.get(PLUGIN_VIEW_ACTIVATE)?.();
    await Promise.all([p1, p2, p3, p4]);
    assert.equal(invokes.length, 2, "activation emits only one IPC per distinct channel/payload");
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
  });

  // Isolated worktree: pi.file-manager/history suppressed, peer plugins still run.
  let groups = await cards.read("s1", () => true);
  assert.deepEqual(called, ["test.other/tasks"]);
  assert.deepEqual(groups.map(g => g.pluginId), ["test.other"]);

  // Cross-project mismatch: pi.file-manager/history suppressed.
  called.length = 0;
  selected = { id: "s2", projectPath: "/proj-b", isolatedWorktree: false };
  workspace = "/proj-a";
  groups = await cards.read("s2", () => true);
  assert.deepEqual(called, ["test.other/tasks"]);

  // Aligned non-worktree checkout: both plugins run.
  called.length = 0;
  workspace = "/proj-b";
  groups = await cards.read("s2", () => true);
  assert.deepEqual(called.sort(), ["pi.file-manager/history", "test.other/tasks"]);
  assert.equal(groups.length, 2);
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

test("context-card-resize clamps width to bounds and persists globally", async () => {
  const {
    CONTEXT_CARD_MIN_WIDTH,
    CONTEXT_CARD_MAX_WIDTH,
    clampContextCardWidth,
    readSavedContextCardWidth,
    saveContextCardWidth,
  } = await import("../src/features/chat/context/context-card-resize.ts");
  assert.equal(clampContextCardWidth(100, 1200), CONTEXT_CARD_MIN_WIDTH);
  assert.equal(clampContextCardWidth(900, 1200), CONTEXT_CARD_MAX_WIDTH);
  assert.equal(clampContextCardWidth(480, 420), 396);
  const store = new Map();
  const origWin = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: k => store.delete(k),
    },
  };
  try {
    assert.equal(readSavedContextCardWidth(), null);
    saveContextCardWidth(385.4);
    assert.equal(readSavedContextCardWidth(), 385);
    saveContextCardWidth(null);
    assert.equal(readSavedContextCardWidth(), null);
  } finally {
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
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
