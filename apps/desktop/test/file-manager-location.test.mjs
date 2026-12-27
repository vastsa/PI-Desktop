import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { fileManagerLocation, supportsFileManagerPosition, FILE_MANAGER_LOCATION_PREFIX } =
  await import("../src/lib/file-manager-location.ts");
const { fileManagerPluginTab, openWorkPanelTabState, switchWorkPanelContextState } =
  await import("../src/lib/work-panel-tabs.ts");
const { createFileManagerLoader } = await import("../src/lib/file-manager-open.ts");
const decode = (location) => JSON.parse(decodeURIComponent(location.slice(FILE_MANAGER_LOCATION_PREFIX.length)));

test("locations retain path spelling, source coordinates, MIME and request identity", () => {
  for (const path of ["src/FilesTab.tsx", "C:\\工程 x\\a#b?.java", "\\\\server\\share\\a.txt", "/scratch/附件#?.txt"]) {
    assert.equal(fileManagerLocation(path), path);
    assert.deepEqual(decode(fileManagerLocation(path, { line: 311, column: 8, mimeType: "text/plain" }, "click-1")),
      { version: 1, path, requestId: "click-1", line: 311, column: 8, mimeType: "text/plain" });
  }
  for (const options of [{ line: 0 }, { line: -1 }, { line: 1.1 }, { line: Infinity }, { line: Number.MAX_SAFE_INTEGER + 1 },
    { column: 2 }, { line: 1, column: 0 }, { mimeType: "" }, { mimeType: "x".repeat(256) }]) {
    assert.throws(() => fileManagerLocation("test.txt", options));
  }
  for (const path of ["", " ", "a\0b", "pi-file-open:v2:anything", "x".repeat(8193)]) assert.throws(() => fileManagerLocation(path));
  assert.throws(() => fileManagerLocation("中".repeat(1000), { line: 1 }));
});

test("only versions with the positioned-location contract receive new requests", () => {
  for (const version of ["0.14.0-pi.2", "0.14.0-pi.3", "0.14.0-pi.10", "0.14.0-pi.2+desktop",
    "0.16.0-pi.1", "0.16.0-pi.2", "0.16.0-pi.10", "0.16.0-pi.1+desktop",
    "0.17.0-pi.1", "0.17.0-pi.2", "0.17.0-pi.10", "0.17.0-pi.1+desktop"]) {
    assert.equal(supportsFileManagerPosition(version), true, version);
  }
  for (const version of ["", "0.13.0", "0.13.1-pi.2", "0.14.0-pi.1", "0.14.0", "0.14.1",
    "0.15.0-pi.1", "0.15.0-pi.2", "0.16.0-pi.0", "0.16.0", "0.16.1-pi.1",
    "0.17.0-pi.0", "0.17.0", "0.17.0-beta.1", "0.17.1-pi.1", "1.0.0",
    "0.14.0-beta.1", "v0.14.0-pi.2", "00.14.0-pi.2", "garbage"]) {
    assert.equal(supportsFileManagerPosition(version), false, version);
  }
});

test("repeated positioned opens update one plugin tab and survive context retention", () => {
  const first = fileManagerPluginTab("file.java", undefined, { line: 311 });
  const again = fileManagerPluginTab("file.java", undefined, { line: 311 });
  assert.notEqual(decode(first.location).requestId, decode(again.location).requestId);
  const context = { ...openWorkPanelTabState({ tabs: [], activeTabId: null }, first), open: true, fileRequest: null };
  const updated = openWorkPanelTabState(context, again);
  assert.equal(updated.tabs.length, 1);
  assert.equal(updated.tabs[0].location, again.location);
  const retained = switchWorkPanelContextState({}, "session", { ...context, ...updated }, "other");
  assert.equal(retained.contexts.session.tabs[0].location, again.location);
});

function environment() {
  const plugin = { id: "pi.file-manager", version: "0.14.0-pi.2", bundled: true, enabled: true,
    permissions: ["ui.view", "fs.read"], scope: { mode: "global", projects: [] } };
  const view = { pluginId: plugin.id, viewId: "manager" };
  const state = { plugin, views: [view], workspace: "/project", enables: [], reloads: [], errors: [], published: [] };
  const deps = {
    listViews: async () => state.views,
    listPlugins: async () => ({ plugins: [state.plugin] }),
    enable: async (id) => { state.enables.push(id); state.plugin.enabled = true; state.views = [view]; },
    reload: async (id) => { state.reloads.push(id); state.views = [view]; return {}; },
    workspace: () => state.workspace,
    publishViews: (views) => state.published.push(views),
    reportFailure: (error) => state.errors.push(error),
  };
  return { state, deps };
}

test("available views still require current grants, project scope and compatible installed version", async () => {
  const { state, deps } = environment();
  const load = createFileManagerLoader(deps);
  assert.deepEqual(await load("/project"), { available: true, positioned: true });
  state.plugin.version = "0.14.0-pi.1";
  assert.deepEqual(await load("/project"), { available: true, positioned: false });
  state.plugin.permissions = ["ui.view"];
  assert.equal((await load("/project")).available, false);
  assert.deepEqual(state.enables, []);
  state.plugin.permissions.push("fs.read");
  state.plugin.scope = { mode: "projects", projects: ["/other"] };
  assert.equal((await load("/project")).available, false);
});

test("bundled startup can be joined but failed/reviewed startup never silently changes grants", async () => {
  const { state, deps } = environment();
  state.plugin.enabled = false; state.views = [];
  const load = createFileManagerLoader(deps);
  const [a, b] = await Promise.all([load("/project"), load("/project")]);
  assert.equal(a.positioned && b.positioned, true);
  assert.deepEqual(state.enables, ["pi.file-manager"]);
  state.views = [];
  deps.reload = async () => ({ review: { required: true } });
  assert.equal((await load("/project")).available, false);
  deps.reload = async () => { throw new Error("runtime unavailable"); };
  assert.equal((await load("/project")).available, false);
  assert.equal(state.errors.length, 1);
  state.plugin.bundled = false;
  assert.equal((await load("/project")).available, false);
});

test("a late workspace result is neither published nor used", async () => {
  const { state, deps } = environment();
  let finish;
  deps.listViews = () => new Promise((resolve) => { finish = resolve; });
  const result = createFileManagerLoader(deps)("/project");
  state.workspace = "/next";
  finish(state.views);
  assert.equal((await result).available, false);
  assert.deepEqual(state.published, []);
});
