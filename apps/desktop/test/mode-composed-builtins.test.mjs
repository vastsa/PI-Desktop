import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { MAX_MODE_PROMPT_FIELDS } from "@pi-desktop/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");

const expected = { agent: ["work"], plan: ["draft", "implement"], goal: ["work"] };

test("preview mode catalog replaces the three existing builtin ids and exposes their actual recipes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mode-preview-builtins-"));
  try {
    const catalog = createModeCatalogService({ dir: directory, composedBuiltins: true });
    const entries = await catalog.catalog();
    assert.deepEqual(entries.modes.map(({ id, source }) => [id, source]), Object.keys(expected).map((id) => [id, "builtin"]));
    for (const [id, stages] of Object.entries(expected)) {
      const definition = await catalog.definition(id);
      assert.equal(definition.source, "builtin");
      assert.equal(definition.version, 2);
      assert.deepEqual(definition.stages.map(({ id }) => id), stages);
      assert.equal(definition.composition.entry, stages[0]);
      assert.match((await catalog.read(id)).source, /^version: 1\n/);
      assert.equal((await catalog.readBundle(id)).source, (await catalog.read(id)).source);
      assert.deepEqual(await catalog.snapshotFor(id), id === "goal" ? definition : undefined);
    }
    const draft = (await catalog.definition("plan")).stages[0];
    assert.equal(draft.permission, "contract");
    assert.deepEqual(draft.exit, [{ kind: "approve", artifact: "plan" }]);
    assert.deepEqual(draft.composition.onPass, { stage: "implement", approval: "manual" });
    await catalog.copy("plan", "my-plan");
    const copied = await catalog.definition("my-plan");
    assert.deepEqual(copied.stages, (await catalog.definition("plan")).stages);
    assert.equal(copied.source, "user");
    const legacy = createModeCatalogService({ dir: directory });
    assert.equal((await legacy.definition("goal")).version, 1);
    assert.equal(await legacy.snapshotFor("plan"), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Settings keeps each builtin's authored YAML layout after a prompt edit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mode-prompt-layout-"));
  try {
    const open = () => createModeCatalogService({ dir: directory, composedBuiltins: true });
    const catalog = open();
    for (const [id, keys] of Object.entries({ agent: ["agent-1"], plan: ["plan-1", "plan-2"], goal: ["goal-1"] })) {
      const bundle = await catalog.readBundle(id);
      for (const key of keys) assert.ok(bundle.source.includes(`    prompt: [${key}]\n`));
      if (id === "goal") assert.ok(bundle.source.includes("    guidance: {firstTurn: goal-start, hasHistory: goal-review, lastTurn: goal-final}\n"));
      const edited = bundle.source.replace(`\n  ${keys[0]}: `, `\n  ${keys[0]}: Edited. `);
      assert.notEqual(edited, bundle.source);
      await catalog.writeBundle(id, { ...bundle, source: edited });
      assert.equal((await open().readBundle(id)).source, edited);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("built-in prompt edits persist separately and never authorize a changed workflow", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mode-preview-prompts-"));
  try {
    const make = () => createModeCatalogService({ dir: directory, composedBuiltins: true });
    const catalog = make();
    const contents = await catalog.readBundle("plan");
    const recipe = parse(contents.source);
    const agent = await catalog.readBundle("agent");
    const [key] = recipe.stages.draft.prompt;
    recipe.stages.draft.guidance = ["budgetInPrompt"];
    recipe.prompts[key] = "Independent Plan review.";
    await catalog.writeBundle("plan", { ...contents, source: stringify(recipe) });
    const reopened = make();
    assert.equal(parse((await reopened.read("plan")).source).prompts[key], recipe.prompts[key]);
    assert.deepEqual(parse((await reopened.read("plan")).source).stages.draft.guidance, ["budgetInPrompt"]);
    assert.match((await reopened.definition("plan")).stages[0].prompt, /Independent Plan review/);
    assert.equal((await reopened.readBundle("agent")).source, agent.source);
    await reopened.copy("plan", "copy-plan");
    assert.equal(parse((await reopened.readBundle("copy-plan")).source).prompts[key], recipe.prompts[key]);
    await assert.rejects(reopened.writeBundle("plan", { ...contents, prompt: "extra" }), { errorCode: "MODE_DEFINITION_INVALID" });
    recipe.stages.draft.permission = "work";
    assert.match((await reopened.validate("plan", stringify(recipe))).errors.join("; "), /stages\.draft\.permission:/);
    await assert.rejects(reopened.writeBundle("plan", { ...contents, source: stringify(recipe) }), { errorCode: "MODE_DEFINITION_INVALID" });
    assert.equal((await make().definition("plan")).stages[0].permission, "contract");
    await writeFile(join(directory, ".builtin-prompts", "plan.yaml"), "references: {}\npermission: work\n");
    const repaired = make();
    assert.ok((await repaired.catalog()).diagnostics.some((d) => d.modeId === "plan" && d.errors.length));
    assert.equal((await repaired.definition("plan")).stages[0].permission, "contract");
    assert.equal((await repaired.readBundle("agent")).source, agent.source);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("loading old Goal settings preserves the saved choices and never rewrites the overlay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mode-preview-upgrade-"));
  try {
    const make = () => createModeCatalogService({ dir: directory, composedBuiltins: true });
    const shipped = parse((await make().readBundle("goal")).source);
    const base = { prompts: { mine: "My own instructions." }, references: { work: ["mine"] } };
    const file = join(directory, ".builtin-prompts", "goal.yaml");
    await mkdir(join(directory, ".builtin-prompts"), { recursive: true });
    async function reopen(overlay) {
      const saved = stringify(overlay);
      await writeFile(file, saved);
      const catalog = make();
      const source = parse((await catalog.readBundle("goal")).source);
      assert.deepEqual(source.stages.work.prompt, ["mine"]);
      assert.equal((await catalog.definition("goal")).stages[0].prompt, base.prompts.mine);
      assert.equal(await readFile(file, "utf8"), saved);
      return source;
    }

    const upgraded = await reopen(base);
    assert.deepEqual(upgraded.stages.work.guidance, shipped.stages.work.guidance);
    assert.deepEqual(upgraded.prompts, { ...base.prompts, ...Object.fromEntries(
      Object.values(shipped.stages.work.guidance).map(key => [key, shipped.prompts[key]])) });

    const collision = await reopen({ ...base, prompts: { ...base.prompts, "goal-start": "Unrelated old field." } });
    assert.equal(collision.prompts["goal-start"], "Unrelated old field.");
    assert.equal(collision.stages.work.guidance.firstTurn, undefined);

    const fullTable = { ...base.prompts, ...Object.fromEntries(Array.from({ length: MAX_MODE_PROMPT_FIELDS - 1 },
      (_, i) => [`saved-${i}`, `Saved prompt ${i}`])) };
    const full = await reopen({ ...base, prompts: fullTable });
    assert.deepEqual(full.prompts, fullTable);
    assert.deepEqual(full.stages.work.guidance, {});

    const legacy = [{ when: "firstTurn", text: "My inline guidance." }, "mine", "budgetInPrompt"];
    for (const work of [legacy, [], {}, { hasHistory: "mine" }]) {
      const saved = await reopen({ ...base, guidance: { work } });
      assert.deepEqual(saved.stages.work.guidance, work);
      assert.deepEqual(saved.prompts, base.prompts);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
