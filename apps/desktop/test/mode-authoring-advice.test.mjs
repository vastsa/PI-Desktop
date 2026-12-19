import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse, stringify } from "yaml";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");

test("configuration advice describes inactive conditions without refusing an intentional design", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mode-authoring-advice-"));
  try {
    const catalog = createModeCatalogService({ dir, composedBuiltins: true });
    const bundle = await catalog.readBundle("agent");
    const recipe = parse(bundle.source);
    recipe.id = "review";
    recipe.stages.work.guidance = { hasHistory: "agent-1" };
    const checked = await catalog.validate(recipe.id, stringify(recipe));
    assert.equal(checked.ok, true);
    assert.deepEqual(checked.advice, [{ path: "stages.work.guidance", kind: "historyInputMissing" }]);
    await catalog.writeBundle(recipe.id, { ...bundle, source: stringify(recipe) });
    assert.deepEqual(parse((await catalog.readBundle(recipe.id)).source).stages.work.guidance, recipe.stages.work.guidance);
    recipe.id = "headless";
    recipe.ui.overlays = [];
    recipe.budget = { maxTurns: null };
    recipe.stages.work.inputs = ["history"];
    recipe.stages.work.guidance.lastTurn = "agent-1";
    recipe.prompts.spare = "Keep for another stage later.";
    const source = stringify(recipe);
    const result = await catalog.validate(recipe.id, source, { ...bundle, source });
    assert.equal(result.ok, true);
    assert.deepEqual(result.advice, [
      { path: "stages.work.inputs", kind: "historyOutputMissing" },
      { path: "stages.work.guidance", kind: "unlimitedLastTurn" },]);
    await catalog.writeBundle(recipe.id, { ...bundle, source });
    assert.deepEqual(parse((await catalog.readBundle(recipe.id)).source), recipe);
    recipe.stages.work.output = ["reply", "history"];
    recipe.budget.maxTurns = 1;
    const updated = stringify(recipe);
    assert.equal((await catalog.validate(recipe.id, updated, { ...bundle, source: updated })).advice, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the editor accepts the Host snapshot ceiling but rejects one byte more before writing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mode-snapshot-bound-"));
  try {
    const catalog = createModeCatalogService({ dir });
    const id = "sized-recipe";
    const stages = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`s${index}`, {
      permission: "inspect", prompt: index === 15 ? "x" : ["reuse"], ...(index < 15 && { next: `s${index + 1}` }),
    }]));
    const recipe = { version: 1, id, label: "Sized", ui: { icon: "search" }, entry: "s0", prompts: { reuse: "界".repeat(5461) }, stages };
    const contents = () => ({ source: stringify(recipe, { aliasDuplicateObjects: false }), prompt: "", agents: {} });
    const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
    await catalog.writeBundle(id, contents());
    const room = 256 * 1024 - bytes(await catalog.definition(id));
    assert.ok(room > 0 && room + 2 <= 16 * 1024);
    stages.s15.prompt = "x".repeat(room + 1);
    const exact = contents();
    await catalog.writeBundle(id, exact);
    assert.equal(bytes(await catalog.definition(id)), 256 * 1024);
    stages.s15.prompt += "x";
    const over = contents();
    assert.ok(Buffer.byteLength(over.source) < 64 * 1024);
    const result = await catalog.validate(id, over.source, over);
    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /snapshot.*262145.*262144/i);
    await assert.rejects(catalog.writeBundle(id, over), { errorCode: "MODE_DEFINITION_INVALID" });
    assert.equal((await catalog.readBundle(id)).source, exact.source);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
