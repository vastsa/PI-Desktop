/**
 * Mode bundle IPC retirement contract (D4).
 *
 * `~/.pi/modes/` custom mode bundles and builtin prompt overrides were retired
 * in favor of Session Expert plugins. The IPC channels remain registered so old
 * callers receive structured `MODES_RETIRED` errors rather than missing-handler
 * crashes, while invalid arguments continue to fail validation first.
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { IPC } = await import("@pi-desktop/shared/protocol");
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { registerModesIpc } = await import("../electron/main/ipc/modes-ipc.ts");

function registrar() {
  const handlers = new Map();
  return {
    handlers,
    ipcMain: { handle: () => undefined },
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
    handleWithEvent() {},
    assertMainWindowSender() {},
    call: (channel, ...args) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`channel not registered: ${channel}`);
      return handler(...args);
    },
  };
}

async function setup() {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "pi-modes-retired-"));
  await mkdir(join(dir, "custom"), { recursive: true });
  await writeFile(join(dir, "custom", "mode.md"), "---\nname: custom\n---\nLegacy\n");
  const ipc = registrar();
  const catalog = createModeCatalogService({ dir });
  registerModesIpc({
    registrar: ipc,
    catalog,
    runs: { get: async () => ({ run: null }), control: async () => ({}), update: async () => ({}), resolve: async () => ({}) },
  });
  return { dir, ipc, catalog };
}

test("modesCatalog ignores ~/.pi/modes/ directories and exposes only builtins", async () => {
  const { dir, ipc } = await setup();
  try {
    const result = await ipc.call(IPC.invoke.modesCatalog);
    assert.deepEqual(result.modes.map((m) => m.id), ["agent", "ptc", "plan", "goal"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("retired mode write, bundle write, copy, and delete channels return MODES_RETIRED", async () => {
  const { dir, ipc } = await setup();
  try {
    await assert.rejects(
      ipc.call(IPC.invoke.modesWrite, { id: "custom", source: "---\nname: custom\n---\nHi\n" }),
      { errorCode: "MODES_RETIRED" },
    );
    await assert.rejects(
      ipc.call(IPC.invoke.modesBundleWrite, { id: "custom", source: "name: custom\n", prompt: "Hi\n", agents: {} }),
      { errorCode: "MODES_RETIRED" },
    );
    await assert.rejects(
      ipc.call(IPC.invoke.modesCopy, { fromId: "agent", toId: "agent-copy" }),
      { errorCode: "MODES_RETIRED" },
    );
    await assert.rejects(
      ipc.call(IPC.invoke.modesDelete, "custom"),
      { errorCode: "MODES_RETIRED" },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a build without a trusted shell reports the open channel as unsupported", async () => {
  const { dir, ipc } = await setup();
  try {
    await assert.rejects(ipc.call(IPC.invoke.modesSkillsOpen, "agent"), {
      errorCode: "UNSUPPORTED",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
