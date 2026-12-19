import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { register, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { writeModePreference } = await import("../electron/main/runtime/mode-bundle-storage.ts");

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "mode-publish-")));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, path: join(dir, "prefs.json"), save: () => writeModePreference(dir, "prefs.json", "updated") };
}

for (const existing of [false, true]) {
  test(`${existing ? "replace" : "create"} publishes only after a successful staged sync`, async t => {
    const { dir, path, save } = await fixture(t);
    if (existing) await fs.writeFile(path, "previous");
    const open = fs.open;
    let fail = true;
    const synced = [];
    t.mock.method(fs, "open", async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (file !== dir) {
          assert.equal(dirname(file), dir);
          assert.notEqual(file, path);
          assert.equal(flags, "wx");
          assert.equal(await fs.readFile(file, "utf8"), "updated");
          if (existing) assert.equal(await fs.readFile(path, "utf8"), "previous");
          else await assert.rejects(fs.stat(path), { code: "ENOENT" });
          if (fail) throw new Error("sync failed");
        } else {
          assert.deepEqual(await fs.readdir(dir), ["prefs.json"]);
        }
        await sync();
        synced.push(file === dir ? "directory" : "file");
      };
      return handle;
    });
    syncBuiltinESMExports();
    await assert.rejects(save(), /sync failed/);
    assert.deepEqual(await fs.readdir(dir), existing ? ["prefs.json"] : []);
    fail = false;
    await save();
    assert.deepEqual(synced, process.platform === "win32" ? ["file"] : ["file", "directory"]);
    assert.equal(await fs.readFile(path, "utf8"), "updated");
    assert.equal((await fs.stat(path)).nlink, 1);
    assert.deepEqual(await fs.readdir(dir), ["prefs.json"]);
  });
}

test("creation cannot replace a file arriving at publication", async t => {
  const { dir, path, save } = await fixture(t);
  const link = fs.link;
  t.mock.method(fs, "link", async (from, to) => {
    await fs.writeFile(path, "late", { flag: "wx" });
    return link(from, to);
  });
  syncBuiltinESMExports();
  await assert.rejects(save(), { code: "EEXIST" });
  assert.equal(await fs.readFile(path, "utf8"), "late");
  assert.deepEqual(await fs.readdir(dir), ["prefs.json"]);
});
