/**
 * Issue #2666: a slow builtin command like /compact must clear its draft as it
 * dispatches, not after it settles, and restore the draft when it fails.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

function stubPlugin() {
  return {
    name: "composer-submit-stubs",
    enforce: "pre",
    resolveId(id) {
      if (id.endsWith("lib/commands")) return "\0commands-stub";
      if (id.endsWith("use-composer-autocomplete")) return "\0autocomplete-stub";
    },
    load(id) {
      if (id === "\0commands-stub") {
        return "export const runPaletteCommand = (...args) => globalThis.__runPaletteCommand(...args);\nexport const runExtensionCommand = () => { throw new Error('not used'); };\n";
      }
      if (id === "\0autocomplete-stub") {
        return "export const resolveComposerCommand = (name) => globalThis.__resolveComposerCommand(name);\n";
      }
    },
  };
}

async function loadSubmit(t) {
  const server = await createServer({
    root: new URL("..", import.meta.url).pathname,
    configFile: false,
    logLevel: "silent",
    plugins: [stubPlugin()],
    resolve: {
      alias: {
        "@pi-desktop/shared": repoRoot + "packages/shared/src/index.ts",
      },
    },
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const { useComposerSubmit } = await server.ssrLoadModule(
    "/src/features/chat/composer/hooks/useComposerSubmit.ts",
  );
  return useComposerSubmit;
}

function makeSubmit(useComposerSubmit, calls, overrides = {}) {
  return useComposerSubmit({
    value: "/compact", draftKey: "session-a", activeSessionId: "session-a",
    modelReady: true, sendBlocked: false, invalidateComposerTransforms() {},
    pasting: false, activeFileReferences: [], t: (key) => key,
    showToast: (message) => calls.push(["toast", message]), queuedPrompts: [],
    sendPrompt: async () => true, steerPrompt: async () => true,
    sendQueuedNow: async () => {},
    draft: {
      ref: { current: null }, draftRevision: () => 1,
      draftSnapshot: (text) => ({ text, fileReferences: [] }),
      clearDraftForKey: (...args) => calls.push(["clear", ...args]),
      restoreDraftForKey: (...args) => calls.push(["restore", ...args]),
    },
    ...overrides,
  });
}

test("a slow builtin command clears its draft while it still runs", async (t) => {
  const useComposerSubmit = await loadSubmit(t);
  const calls = [];
  let settlePalette;
  globalThis.__resolveComposerCommand = async (name) => {
    if (name !== "compact") throw new Error("unexpected command " + name);
    return { status: "resolved", command: { name: "compact", title: "Compact", kind: "builtin", id: "builtin.agent.compact" } };
  };
  globalThis.__runPaletteCommand = () => new Promise((resolve) => { settlePalette = resolve; });
  t.after(() => { delete globalThis.__resolveComposerCommand; delete globalThis.__runPaletteCommand; });

  const pending = makeSubmit(useComposerSubmit, calls).submit();
  // The command RPC is still pending, yet the draft must already be cleared.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.filter(([kind]) => kind === "clear").length, 1, "draft not cleared while the command runs");
  assert.equal(calls.some(([kind]) => kind === "restore"), false);
  assert.ok(settlePalette, "palette command not started");
  settlePalette();
  await pending;
  assert.equal(calls.some(([kind]) => kind === "restore"), false, "settling the command restored the draft");
});

test("a failing builtin command restores the draft", async (t) => {
  const useComposerSubmit = await loadSubmit(t);
  const calls = [];
  globalThis.__resolveComposerCommand = async () => ({
    status: "resolved",
    command: { name: "compact", title: "Compact", kind: "builtin", id: "builtin.agent.compact" },
  });
  globalThis.__runPaletteCommand = () => Promise.reject(new Error("compact failed"));
  t.after(() => { delete globalThis.__resolveComposerCommand; delete globalThis.__runPaletteCommand; });

  await makeSubmit(useComposerSubmit, calls).submit();
  assert.equal(calls.filter(([kind]) => kind === "clear").length, 1);
  assert.equal(calls.filter(([kind]) => kind === "restore").length, 1, "failure did not restore the draft");
  assert.deepEqual(calls.find(([kind]) => kind === "toast"), ["toast", "compact failed"]);
});
