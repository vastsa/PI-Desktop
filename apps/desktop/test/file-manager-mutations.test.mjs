import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("bundled file manager creates, renames and moves real entries with valid names", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-file-mutations-"));
  const previous = globalThis.pi;
  globalThis.pi = { workspace: { get: async () => ({ path: root }) }, plugin: { getDataPath: async () => null, getSettings: async () => ({}) } };
  const require = createRequire(import.meta.url);
  const entry = require.resolve("../resources/plugins/pi.file-manager/main.js");
  delete require.cache[entry];
  const plugin = require(entry);
  try {
    await plugin.onLoad();
    const file = await plugin.onPanelInvoke("fm.create", { parent: "", name: " new-file.txt ", isDirectory: false });
    assert.equal(file.ok, true, JSON.stringify(file));
    assert.equal(file.entry.path, "new-file.txt");
    assert.equal(await readFile(join(root, "new-file.txt"), "utf8"), "");
    const folder = await plugin.onPanelInvoke("fm.create", { name: "新文件夹", isDirectory: true });
    assert.equal(folder.ok, true, JSON.stringify(folder));
    assert.equal(folder.entry.isDirectory, true);
    const renamed = await plugin.onPanelInvoke("fm.rename", { path: "new-file.txt", newName: "renamed.txt" });
    assert.equal(renamed.ok, true, JSON.stringify(renamed));
    const moved = await plugin.onPanelInvoke("fm.move", { from: "renamed.txt", toDir: "新文件夹" });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(moved.entry.path, "新文件夹/renamed.txt");
    assert.equal((await stat(join(root, "新文件夹/renamed.txt"))).isFile(), true);
    for (const name of ["", ".", "..", "../escape", "a/b", "a\\b", "bad\0name", "bad:name", "CON", "nul.txt", "trailing."]) {
      const rejected = await plugin.onPanelInvoke("fm.create", { name });
      assert.equal(rejected.ok, false, name);
      assert.equal(rejected.code, "INVALID_NAME", JSON.stringify(rejected));
      const renameRejected = await plugin.onPanelInvoke("fm.rename", { path: "新文件夹/renamed.txt", newName: name });
      assert.equal(renameRejected.code, "INVALID_NAME", JSON.stringify(renameRejected));
    }
    const duplicate = await plugin.onPanelInvoke("fm.create", { name: "新文件夹", isDirectory: true });
    assert.equal(duplicate.code, "EXISTS");
  } finally {
    await plugin.onUnload();
    globalThis.pi = previous;
    delete require.cache[entry];
    await rm(root, { recursive: true, force: true });
  }
});

test("saving in one docked editor uses its own folder after another editor changes folders", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-file-manager-session-folders-"));
  const first = join(temp, "first");
  const second = join(temp, "second");
  const other = join(temp, "other");
  const workspace = { path: first, name: "first", projectId: "fixture", roots: [
    { path: first, name: "first", primary: true },
    { path: second, name: "second", primary: false },
  ] };
  const previous = globalThis.pi;
  let visibleWorkspace = workspace;
  globalThis.pi = {
    workspace: { get: async () => visibleWorkspace },
    plugin: { getDataPath: async () => null, getSettings: async () => ({}), setSettings: async () => {} },
    fs: {},
  };
  const require = createRequire(import.meta.url);
  const entry = require.resolve("../resources/plugins/pi.file-manager/main.js");
  delete require.cache[entry];
  const plugin = require(entry);
  try {
    await Promise.all([mkdir(first), mkdir(second), mkdir(other)]);
    await Promise.all([
      writeFile(join(first, "note.txt"), "first\n"),
      writeFile(join(second, "note.txt"), "other\n"),
      writeFile(join(other, "note.txt"), "third\n"),
    ]);
    const stamp = new Date("2026-01-01T12:00:00Z");
    await Promise.all([first, second, other].map((dir) => utimes(join(dir, "note.txt"), stamp, stamp)));
    await plugin.onLoad();
    const initial = await plugin.onPanelInvoke("fm.read", { path: "note.txt", folderPath: first }, workspace);
    assert.equal(initial.text, "first\n");
    assert.equal((await plugin.onPanelInvoke("fm.prefs.set", {
      partial: { projectRoots: { "p:fixture": second } },
    }, workspace)).ok, true);
    assert.equal((await plugin.onPanelInvoke("fm.read", { path: "note.txt", folderPath: second }, workspace)).text, "other\n");
    const save = () => plugin.onPanelInvoke("fm.write", {
      path: initial.path, folderPath: first, text: "owned edit\n", expectedSize: initial.size, expectedMtimeMs: initial.mtimeMs,
    }, workspace);
    assert.equal((await save()).ok, true);
    assert.equal(await readFile(join(first, "note.txt"), "utf8"), "owned edit\n");
    assert.equal(await readFile(join(second, "note.txt"), "utf8"), "other\n");
    visibleWorkspace = { path: other, name: "other" };
    assert.equal((await plugin.onPanelInvoke("fm.read", { path: "note.txt", folderPath: first }, workspace)).text, "owned edit\n");
    assert.equal((await plugin.onPanelInvoke("fm.write", {
      path: "note.txt", folderPath: other, text: "must not write\n",
    }, workspace)).code, "WORKSPACE_CHANGED");
    assert.equal((await plugin.onPanelInvoke("fm.write", {
      path: "note.txt", text: "must not write\n",
    }, workspace)).code, "WORKSPACE_CHANGED");
    assert.equal(await readFile(join(other, "note.txt"), "utf8"), "third\n");

    const { DatabaseSync } = await import("node:sqlite");
    for (const [folder, table] of [[first, "alpha"], [second, "bravo"]]) {
      const file = join(folder, "same.db");
      const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE ${table} (id INTEGER)`);
      db.close();
      await utimes(file, stamp, stamp);
    }
    const tables = async (folderPath) => {
      const result = await plugin.onPanelInvoke("fm.sqlite.open", { path: "same.db", folderPath }, workspace);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.objects.map(({ name }) => name);
    };
    assert.deepEqual(await tables(first), ["alpha"]);
    assert.deepEqual(await tables(second), ["bravo"]);
    assert.deepEqual(await tables(first), ["alpha"]);
  } finally {
    await plugin.onUnload();
    globalThis.pi = previous;
    delete require.cache[entry];
    await rm(temp, { recursive: true, force: true });
  }
});
