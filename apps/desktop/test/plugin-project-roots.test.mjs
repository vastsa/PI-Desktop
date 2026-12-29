import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-project-roots-")));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
process.env.PI_DESKTOP_DATA_DIR = join(base, "data");
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const permissions = ["fs.read", "fs.write"];
const selected = { root: "userSelected", scope: [] };
function harness(t) {
  const dir = mkdtempSync(join(base, "case-"));
  const state = { workspace: mkdtempSync(join(dir, "work-")), pick: null, active: true };
  const runtime = new PluginRuntime({
    hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess({ entry }) {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return {
        postMessage: message => { if (child.connected) child.send(message); },
        onMessage: handler => child.on("message", handler),
        onExit: handler => child.on("exit", handler),
        kill: () => child.kill(),
      };
    },
    getWorkspacePath: () => state.workspace,
    getActiveSession: () => ({ sessionId: "s", projectPath: state.workspace }),
    isPluginActiveInProject: () => state.active,
    pickDirectory: async () => state.pick,
    protectedPaths: () => [process.env.PI_DESKTOP_DATA_DIR],
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  async function load(id = "roots.test", granted = permissions, write = selected) {
    const path = mkdtempSync(join(dir, "plugin-"));
    writeFileSync(join(path, "manifest.json"), JSON.stringify({ schemaVersion: 1, id, name: id,
      version: "1.0.0", main: "main.js", permissions, fs: { read: selected, write } }));
    writeFileSync(join(path, "main.js"), `module.exports = {
      async onPanelInvoke(channel, input) {
        try { return await pi.fs.projectRoot(input); } catch (error) { return error.code; }
      }
    };`);
    await runtime.loadFromPath(path, granted);
    return (kind, fields) => runtime.invokePanelBridge(id, "test.operation", { kind, ...fields });
  }
  return { state, runtime, load, dir };
}

test("process grants are independent, owner-bound, revocable and generation-local", async t => {
  const { state, runtime, load, dir } = harness(t);
  const root = await load();
  await assert.rejects(runtime.invokePanelBridge("roots.test", "fs.projectRoot", { kind: "choose" }), { code: "PERMISSION_DENIED" });
  assert.equal(await root("choose"), null);
  state.pick = mkdtempSync(join(dir, "picked-"));
  const a = await root("choose");
  const b = await root("choose");
  assert.equal(a.path, state.pick);
  assert.notEqual(a.id, b.id);
  const other = await load("roots.other");
  assert.equal(await other("check", { id: a.id }), null);
  assert.equal(await other("release", { id: a.id }), null);
  assert.deepEqual(await root("check", { id: a.id }), a);
  assert.equal(await root("release", { id: a.id }), null);
  assert.equal(await root("check", { id: a.id }), null);
  assert.deepEqual(await root("check", { id: b.id }), b);
  await assert.rejects(runtime.invokePanelBridge("roots.test", "fs.list", { path: "" }));
  const reloaded = await load();
  assert.equal(await reloaded("check", { id: b.id }), null);
});

test("workspace switch cannot revive old ids; linked and replaced roots fail closed", async t => {
  const { state, runtime, load, dir } = harness(t);
  const root = await load();
  const work = await root("workspace");
  assert.equal(work.path, state.workspace);
  state.pick = state.workspace;
  const chosen = await root("choose");
  state.workspace = null;
  runtime.broadcastEvent("workspace:changed");
  assert.equal(await root("workspace"), "NOT_FOUND");
  state.workspace = "remote-project:example";
  assert.equal(await root("workspace"), "NOT_FOUND");
  state.workspace = work.path;
  assert.equal(await root("check", { id: work.id }), null);
  assert.deepEqual(await root("check", { id: chosen.id }), chosen);
  renameSync(work.path, join(dir, "old"));
  mkdirSync(work.path);
  assert.equal(await root("check", { id: chosen.id }), null);
  const replaced = await root("workspace");
  renameSync(work.path, join(dir, "target"));
  symlinkSync(join(dir, "target"), work.path, "junction");
  assert.equal(await root("check", { id: replaced.id }), null);
  assert.equal(await root("choose"), "NOT_FOUND");
});

test("strict input, both grants, activation and both userSelected declarations required", async t => {
  const { state, load } = harness(t);
  const root = await load();
  assert.equal(await root("choose", { path: state.workspace }), "INVALID_ARGUMENT");
  assert.equal(await root("check"), "INVALID_ARGUMENT");
  assert.equal(await root("release", { id: "../x" }), "INVALID_ARGUMENT");
  state.active = false;
  assert.equal(await root("workspace"), "PERMISSION_DENIED");
  state.active = true;
  for (const granted of permissions) {
    const limited = await load("roots.limited", [granted]);
    assert.equal(await limited("choose"), "PERMISSION_DENIED");
  }
  const mixed = await load("roots.mixed", permissions, { root: "workspace", scope: ["docs/**"] });
  assert.equal(await mixed("workspace"), "PERMISSION_DENIED");
});
