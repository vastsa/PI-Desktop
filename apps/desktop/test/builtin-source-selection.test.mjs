import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
import { builtinModeSource } from "@pi-desktop/agent-runtime";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { registerModesIpc } = await import("../electron/main/ipc/modes-ipc.ts");
const { modesApi, parseModeCatalog } = await import("../src/features/modes/modes-api.ts");
const { createModeRunCoordinator } = await import("../electron/main/runtime/mode-runs.ts");

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "mode-selection-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = join(dir, "goal");
  await mkdir(folder);
  const file = join(folder, "mode.md");
  const original = builtinModeSource("goal").replace("maxTurns: 20", "maxTurns: 2");
  await writeFile(file, original);
  const catalog = createModeCatalogService({dir, composedBuiltins:true});
  const handlers = new Map();
  const invalidate = t.mock.fn(async () => {});
  registerModesIpc({registrar:{handle: (name, handler) => handlers.set(name, handler)}, catalog, runs:{}, invalidateCacheWarming:invalidate});
  const previous = globalThis.window;
  globalThis.window = { piDesktop: {invoke: async (channel, ...args) => ({ok:true, data:await handlers.get(channel)(...args)})} };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  return { catalog, handlers, file, original, invalidate, dir };
}
function goal(catalog) {
  const entries = catalog.modes.filter(m => m.id === "goal");
  assert.equal(entries.length, 1);
  return entries[0];
}

test("legacy Goal keeps its budget until explicit selection and can be restored without a file rewrite", async t => {
  const {catalog, file, original, invalidate, dir} = await fixture(t);
  const current = goal(await modesApi.catalog());
  assert.equal(current.override.selection, "legacy");
  assert.equal(current.override.notice, true);
  assert.equal(current.override.legacy.maxTurns, 2);
  assert.equal(current.override.builtin.maxTurns, 20);
  const acknowledged = goal(await modesApi.selectBuiltin("goal", "legacy", current.override.fingerprint));
  assert.equal(acknowledged.override.notice, false);
  await modesApi.setEnabled("goal", false);
  const shipped = goal(await modesApi.selectBuiltin("goal", "builtin", acknowledged.override.fingerprint));
  assert.equal(shipped.readOnly, true);
  assert.equal(shipped.enabled, false);
  assert.equal(shipped.override.selection, "builtin");
  assert.equal((await catalog.definition("goal")).budget.maxTurns, 20);
  assert.equal(invalidate.mock.callCount(), 3);
  const restart = createModeCatalogService({dir,composedBuiltins:true});
  assert.equal(goal(await restart.catalog()).override.selection, "builtin");
  await assert.rejects(restart.snapshotFor("goal"), {errorCode:"MODE_DISABLED"});
  await modesApi.selectBuiltin("goal", "legacy", shipped.override.fingerprint);
  assert.equal((await catalog.definition("goal")).budget.maxTurns, 2);
  assert.equal(await readFile(file,"utf8"), original);
});

test("source selection rejects non-builtin IDs, malformed choices and stale confirmation", async t => {
  const {handlers, file, original, invalidate} = await fixture(t);
  const select = handlers.get(IPC.invoke.modesSelectBuiltin);
  const {override} = goal(await modesApi.catalog());
  for (const args of [["custom", "legacy", override.fingerprint], ["goal", "replace", override.fingerprint],
    ["goal", "legacy", ""], ["goal", "legacy", null], ["../goal", "builtin", override.fingerprint]]) {
    await assert.rejects(select(...args), {errorCode:"INVALID_ARGUMENT"});
  }
  const updated = original.replace("maxTurns: 2", "maxTurns: 4");
  await writeFile(file, updated);
  await assert.rejects(select("goal", "builtin", override.fingerprint));
  assert.equal(invalidate.mock.callCount(), 0);
  assert.equal(goal(await modesApi.catalog()).override.legacy.maxTurns, 4);
  assert.equal(await readFile(file, "utf8"), updated);
});

test("catalog events cannot inject an override into an unrelated row", () => {
  const row = {id:"goal",source:"builtin",available:true,label:"Goal",enabled:true};
  const override = {selection:"legacy",status:"valid",fingerprint:"a".repeat(64),notice:true,
    legacy:{maxTurns:2,maxTokens:null},builtin:{maxTurns:20,maxTokens:null}};
  const parse = entry => parseModeCatalog({modes:[entry],directory:"test"}).modes[0]?.override;
  assert.deepEqual(parse({...row,override}),override);
  assert.equal(parse({...row,id:"mine",source:"user",override}),undefined);
  assert.equal(parse({...row,override:{...override,selection:"other"}}),undefined);
  assert.equal(parse({...row,override:{...override,legacy:{maxTurns:-1}}}),undefined);
});

test("changing the Plan source does not bypass an existing composed draft awaiting clarification", async () => {
  const run = {id:"old", sessionId:"s", revision:4, state:"waiting", waitReason:"turn_end", stageId:"draft",
    modeId:"plan", composition:{entry:"draft"}, roundsCompleted:0, tokensUsed:0, maxTokens:null, maxTurns:null};
  const snapshot = {id:"plan", version:2, composition:run.composition, source:"builtin"};
  const legacy = {id:"plan", version:1, source:"user", prompt:"My old prompt", stages:[]};
  let open = run;
  const host = {async call(method, params) {
    if (method === "modes.get") return {run:open};
    assert.equal(method, "modes.claimTurn");
    assert.equal(params.runId, run.id);
    return {claimed:true,run,definition:snapshot,enteredStage:false};
  }};
  const runs = createModeRunCoordinator({getHost:()=>host, catalog:{async assertEnabled(){}, async definition(){return legacy;}}});
  const request = {sessionId:"s", turnId:"next", sessionMode:"plan", origin:"user", content:"More detail"};
  const current = await runs.prepareTurn(request);
  assert.equal(current?.modeTurn?.runId, run.id);
  assert.equal(current.definition, snapshot);
  open = null;
  const fresh = await runs.prepareTurn({...request, sessionId:"new", turnId:"fresh"});
  assert.equal(fresh?.modeTurn, undefined);
  assert.equal(fresh?.definition ?? await runs.definitionForPrompt("plan"), legacy);
});
