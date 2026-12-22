import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [registry, dispatch, specEn] = await Promise.all([
  read("../electron/main/builtin-commands.ts"),
  read("../src/lib/commands.ts"),
  read("../../../docs/spec/04-ux/04-builtin-commands.md"),
]);

const coreIds = [
  "builtin.task.plan",
  "builtin.task.goal",
  "builtin.session.new",
  "builtin.agent.compact",
  "builtin.session.fast",
  "builtin.session.ultrafast",
];

const coreAliases = ["plan", "goal", "new", "compact", "fast", "ultrafast"];

const removedIds = [
  "builtin.mode.agent",
  "builtin.mode.ptc",
  "builtin.mode.plan",
  "builtin.mode.goal",
  "builtin.session.delete",
  "builtin.agent.abort",
  "builtin.project.open",
  "builtin.project.clear",
  "builtin.settings.open",
  "builtin.settings.providers",
  "builtin.settings.import",
  "builtin.plugins.open",
  "builtin.plugins.loadDev",
  "builtin.logs.open",
  "builtin.session.rename",
  "builtin.commandPalette.show",
  "builtin.app.reloadWindow",
  "builtin.app.toggleDevtools",
];

test("builtin registry exposes exactly the six core commands and aliases", () => {
  const ids = [...registry.matchAll(/\bid: "([^"]+)"/g)].map((match) => match[1]);
  const aliases = [...registry.matchAll(/slash: "([^"]+)"/g)].map((match) => match[1]);

  assert.deepEqual(ids, coreIds);
  assert.deepEqual(aliases, coreAliases);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(aliases).size, aliases.length);
  for (const id of coreIds) {
    assert.match(specEn, new RegExp("`" + id + "`"));
  }
  for (const alias of coreAliases) {
    assert.match(specEn, new RegExp("`/" + alias + "`"));
  }
  for (const id of removedIds) {
    assert.doesNotMatch(specEn, new RegExp("`" + id + "`"));
  }
});

test("renderer dispatch keeps only core cases and drops legacy aliases", () => {
  for (const id of coreIds) {
    assert.match(dispatch, new RegExp(`case "${id}"`));
  }
  for (const id of removedIds) {
    assert.doesNotMatch(dispatch, new RegExp(`case "${id}"`));
  }
  assert.doesNotMatch(dispatch, /builtin\.(newChat|openProject|openSettings)/);
});
