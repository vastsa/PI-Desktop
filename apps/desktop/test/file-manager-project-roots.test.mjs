import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("promoting a project folder keeps the file manager's workspace guard consistent", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-fm-root-promotion-"));
  const [first, second, unrelated, scratch] = ["first", "second", "unrelated", "scratch"].map((name) => join(base, name));
  const previous = globalThis.pi;
  const require = createRequire(import.meta.url);
  const entry = require.resolve("../resources/plugins/pi.file-manager/main.js");
  delete require.cache[entry];
  const plugin = require(entry);
  const root = (path, primary) => ({ path, name: path.split(/[\\/]/).at(-1), primary });
  let ws = { path: first, name: "first", projectId: "group", roots: [root(first, true), root(second, false)] };
  let writes = 0;
  globalThis.pi = {
    workspace: { get: async () => ws },
    session: { getActiveDirectory: async () => ({ sessionId: "session", path: scratch, projectPath: first }) },
    plugin: { getDataPath: async () => null, getSettings: async () => ({}), setSettings: async () => { writes++; } },
  };
  try {
    for (const folder of [first, second, unrelated, scratch]) await mkdir(folder);
    await writeFile(join(first, "first.txt"), "first");
    await writeFile(join(second, "second.txt"), "second");
    await writeFile(join(unrelated, "unrelated.txt"), "unrelated");
    await plugin.onLoad();
    // The host keeps the open session on its original path after a promotion;
    // its project metadata immediately identifies the new primary folder.
    ws = { ...ws, roots: [root(second, true), root(first, false)] };
    const hello = await plugin.onPanelInvoke("fm.hello", {});
    const selection = await plugin.onPanelInvoke("fm.prefs.set", {
      workspacePath: hello.root.path, partial: { projectRoots: { "p:group": second } },
    });
    assert.equal(selection.ok, true, JSON.stringify(selection));
    assert.equal(hello.root.path, first);
    assert.equal(hello.root.roots.find((item) => item.primary).path, second);
    assert.equal(hello.root.sessionDirectory.path, scratch);
    assert.deepEqual((await plugin.onPanelInvoke("fm.workspace", {})).root, hello.root);
    const listing = await plugin.onPanelInvoke("fm.list", { path: "", workspacePath: hello.root.path, expectedRoot: second });
    assert.equal(listing.ok, true, JSON.stringify(listing));
    assert.deepEqual(listing.entries.map((item) => item.path), ["second.txt"]);
    for (const expectedRoot of [first, unrelated]) {
      const rejected = await plugin.onPanelInvoke("fm.list", { path: "", workspacePath: hello.root.path, expectedRoot });
      assert.equal(rejected.code, "WORKSPACE_CHANGED");
    }
    ws = { path: unrelated, name: "unrelated", projectId: "other", roots: [root(unrelated, true)] };
    const stale = await plugin.onPanelInvoke("fm.prefs.set", {
      workspacePath: hello.root.path, partial: { projectRoots: { "p:group": first } },
    });
    assert.equal(stale.code, "WORKSPACE_CHANGED");
    assert.equal(writes, 1);
  } finally {
    await plugin.onUnload();
    globalThis.pi = previous;
    delete require.cache[entry];
    await rm(base, { recursive: true, force: true });
  }
});
