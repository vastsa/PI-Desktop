import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, symlink } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPluginSessionContext } = await import("../electron/main/services/plugin-session-context.ts");
const { createPluginSessionDirectory } = await import("../electron/main/services/plugin-session-directory.ts");

async function fixture(context) {
  const dataDir = await mkdtemp(join(tmpdir(), "plugin-directory-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const pluginSession = createPluginSessionContext({ getActiveTurn: () => null, announce() {} });
  const projects = new Map([["temp", null], ["bound", "/project"], ["ssh", "remote-project:host"]]);
  const host = {
    isAvailable: () => true,
    async call(method, input) {
      assert.equal(method, "session.ensureScratchDirectory");
      if (!projects.has(input.sessionId) || projects.get(input.sessionId) !== input.projectPath) return { path: null };
      const path = join(dataDir, "scratch", input.sessionId);
      await mkdir(path, { recursive: true });
      return { path };
    },
  };
  const read = createPluginSessionDirectory({ dataDir, getHost: () => host, pluginSession,
    pluginActiveInProject: (id, project) => id === "global" || project === "/project" });
  const select = (sessionId, projectPath = projects.get(sessionId) ?? null) => pluginSession.setActiveSession({ sessionId, projectPath });
  return { read, select, dataDir, host };
}

test("local sessions expose distinct usable directories without inheriting a project", async context => {
  const { read, select, dataDir } = await fixture(context);
  assert.equal(await read("global"), null);
  select("bound");
  const path = join(dataDir, "scratch", "bound");
  assert.deepEqual(await read("scoped"), { sessionId: "bound", projectPath: "/project", path });
  assert.ok((await stat(path)).isDirectory());
  select("temp");
  assert.equal(await read("scoped"), null);
  assert.deepEqual(await read("global"), { sessionId: "temp", projectPath: null, path: join(dataDir, "scratch", "temp") });
  for (const id of ["native-pi:abc", "remote:abc", "../escape", "unknown", "ssh"]) {
    select(id);
    assert.equal(await read("global"), null);
  }
  select("bound", null);
  assert.equal(await read("global"), null);
});

test("stale selections, out-of-tree paths and symlinked directories fail closed", async context => {
  const { read, select, dataDir, host } = await fixture(context);
  select("bound");
  const call = host.call;
  host.call = async (method, input) => {
    select("temp"); select("bound");
    return call(method, input);
  };
  assert.equal(await read("global"), null);
  host.call = async () => ({ path: join(dataDir, "other") });
  assert.equal(await read("global"), null);
  const path = join(dataDir, "scratch", "bound");
  await rm(path, { recursive: true });
  host.call = async () => ({ path });
  assert.equal(await read("global"), null);
  await assert.rejects(stat(path), { code: "ENOENT" });
  await symlink(dataDir, path, "junction");
  assert.equal(await read("global"), null);
});
