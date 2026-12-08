import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPluginContextCards, invalidateContextCardScope } = await import("../electron/main/plugin-context-cards.ts");

test("refresh hints are bounded to declared cards, the source plugin and the live local selection", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const plugin = { manifest: { id: "test.cards", contributes: { contextCards: [{ id: "list" }, { id: "other" }] } },
    permissions: new Set(["ui.contextCards"]), ready: true, child: {} };
  let selected = { id: "local-1", projectPath: "/workspace" };
  let allowed = true;
  const notices = [];
  const cards = createPluginContextCards({ plugins: { getLoaded: () => plugin }, selection: () => selected,
    currentWorkspacePath: () => "/workspace", pluginActiveInProject: () => allowed, locale: () => "en",
    sendRefresh: (id, changed) => notices.push([id, changed]) });
  assert.throws(() => cards.refresh(plugin, "foreign", selected.id), { errorCode: "INVALID_ARGUMENT" });
  assert.throws(() => cards.refresh({ ...plugin, permissions: new Set() }, "list", selected.id), { errorCode: "PERMISSION_DENIED" });
  for (let n = 0; n < 20; n++) cards.refresh(plugin, "list", selected.id);
  cards.refresh(plugin, "other", selected.id);
  cards.refresh(plugin, "list", "local-2");
  assert.deepEqual(notices, []);
  t.mock.timers.tick(350);
  assert.deepEqual(notices, [["local-1", [{ pluginId: "test.cards", id: "list" }, { pluginId: "test.cards", id: "other" }]]]);
  cards.refresh(plugin, "list", selected.id);
  selected = { ...selected, id: "local-2" }; cards.selectionChanged();
  t.mock.timers.tick(350);
  cards.refresh(plugin, "list", selected.id);
  invalidateContextCardScope(plugin);
  t.mock.timers.tick(350);
  allowed = false; cards.refresh(plugin, "list", selected.id);
  t.mock.timers.tick(350);
  assert.equal(notices.length, 1);
});
