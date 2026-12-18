import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { openModeSkillsDirectory, saveModeBundleSettings } = await import("../electron/main/runtime/mode-bundle-settings.ts");
const { enabledModeSkills, loadModeSkillDocument } = await import("../electron/main/runtime/mode-skills.ts");

const expectedStages = { agent: ["work"], ptc: ["work"], plan: ["draft", "implement"], goal: ["work"] };
const locked = { errorCode: "MODE_DEFINITION_INVALID" };

test("shipped Plan approval starts work directly and Goal uses English evidence headings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "shipped-recipes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const catalog = createModeCatalogService({ dir, composedBuiltins: true });
  const plan = parse((await catalog.readBundle("plan")).source);
  assert.equal(plan.budget, undefined);
  assert.deepEqual(plan.stages.draft.budget, { maxTurns: 5 });
  assert.equal(plan.stages.implement.budget, undefined);
  assert.match(plan.prompts["plan-1"], /asktool/);
  assert.deepEqual(plan.stages.draft.gates, [{ id: "review", approve: "plan" }]);
  assert.deepEqual(plan.stages.draft.next.onUnmet, { review: "draft", all: "wait" });
  assert.deepEqual(plan.stages.draft.next.onPass, { stage: "implement", approval: "none" });
  assert.deepEqual(plan.stages.implement.inputs, ["request", "approved:plan"]);
  assert.match(plan.description, /approv/i);
  assert.doesNotMatch(plan.prompts["plan-1"], /start execution separately/);
  const goal = parse((await catalog.readBundle("goal")).source);
  assert.match(goal.description, /evidence/i);
  assert.deepEqual(goal.artifacts.evidence, { path: "reports/{runId}/evidence.md", headings: ["Objective", "Acceptance criteria", "Evidence"] });
  assert.deepEqual(goal.stages.work.gates, [{ check: { name: "check:evidence", artifact: "evidence" } }]);
  assert.ok(goal.stages.work.output.includes("reply"));
  assert.ok(plan.stages.draft.output.includes("reply"));
  assert.equal(plan.stages.implement.output, "reply");
  assert.match(goal.prompts["goal-1"], /Acceptance criteria/);
  for (const id of Object.keys(expectedStages)) {
    const { source } = await catalog.readBundle(id);
    assert.match(source, /^[\r\n\x20-\x7e]+$/, id);
    assert.ok(parse(source).description);
  }
});

for (const [id, stages] of Object.entries(expectedStages)) {
  test(`shipped ${id} ignores user overrides and supports only enablement changes`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "shipped-mode-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const open = () => createModeCatalogService({ dir, composedBuiltins: true });
    const catalog = open();
    const builtin = await catalog.definition(id);
    const bundle = await catalog.readBundle(id);
    assert.equal(builtin.source, "builtin");
    assert.equal(builtin.version, 2);
    assert.deepEqual(builtin.stages.map(({ id: stage }) => stage), stages);
    assert.equal(builtin.composition.entry, stages[0]);
    const recipe = parse(bundle.source);
    const promptId = recipe.stages[stages[0]].prompt[0];
    const marker = "Do not load this old override.";
    const prompts = { ...recipe.prompts, [promptId]: marker };
    const overlay = stringify({ prompts, references: Object.fromEntries(stages.map(stage => [stage, recipe.stages[stage].prompt])) });
    const override = stringify({ ...recipe, prompts });
    const saved = new Map([
      [join(dir, ".builtin-prompts", `${id}.yaml`), overlay],
      [join(dir, id, "mode.yaml"), override],
      [join(dir, id, "mode.md"), marker],
      [join(dir, id, "skills", "private", "SKILL.md"), `---\nname: private\ndescription: Private test skill.\n---\n${marker}\n`],
    ]);
    await mkdir(join(dir, ".builtin-prompts"));
    await mkdir(join(dir, id, "skills", "private"), { recursive: true });
    for (const [file, content] of saved) await writeFile(file, content);

    const reopened = open();
    assert.deepEqual(await reopened.definition(id), builtin);
    assert.equal((await reopened.read(id)).source, bundle.source);
    assert.deepEqual(await reopened.readBundle(id), bundle);
    const { modes, diagnostics } = await reopened.catalog();
    assert.equal(modes.find((entry) => entry.id === id).override, undefined);
    assert.ok(diagnostics.some((diagnostic) => diagnostic.modeId === id && diagnostic.warnings.some((warning) => /versioned.*ignored/.test(warning))));
    assert.ok(Object.values(recipe.prompts).every(text => /^[\x20-\x7e]+$/.test(text)));
    assert.equal((await reopened.validate(id, override)).ok, false);
    await assert.rejects(reopened.write(id, override), locked);
    await assert.rejects(reopened.write(id, marker, "legacy"), locked);
    await assert.rejects(reopened.writeBundle(id, { ...bundle, source: override }), locked);
    await assert.rejects(reopened.writeBundle(id, { ...bundle, agents: { "agents/private.agent.md": marker } }), locked);
    await assert.rejects(reopened.remove(id), locked);
    await assert.rejects(reopened.copy(id, "copied-mode"), locked);
    await assert.rejects(saveModeBundleSettings(reopened, id, { includeGlobalSubagents: true }), locked);
    await assert.rejects(saveModeBundleSettings(reopened, id, { disabledSkills: ["private"] }), locked);
    await assert.rejects(saveModeBundleSettings(reopened, id, { disabledSkills: [] }), locked);
    await assert.rejects(openModeSkillsDirectory(reopened, id, async () => assert.fail("Opened a builtin folder")), locked);
    assert.deepEqual(await enabledModeSkills(reopened, id), []);
    await assert.rejects(loadModeSkillDocument(reopened, id, `mode:${id}/private`), { errorCode: "MODE_SKILL_NOT_FOUND" });

    const disabled = await reopened.setEnabled(id, false);
    assert.deepEqual(disabled.modes.filter(entry => !entry.enabled).map(entry => entry.id), [id]);
    await assert.rejects(open().assertEnabled(id), { errorCode: "MODE_DISABLED" });
    await open().setEnabled(id, true);
    await open().assertEnabled(id);
    assert.deepEqual(await open().definition(id), builtin);
    for (const [file, content] of saved) assert.equal(await readFile(file, "utf8"), content);
  });
}

test("a custom Plan starter may override or remove the draft limit", async t => {
  const dir = await mkdtemp(join(tmpdir(), "draft-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const catalog = createModeCatalogService({ dir, composedBuiltins: true });
  const bundle = await catalog.readBundle("plan");
  const recipe = parse(bundle.source);
  recipe.id = "custom-plan";
  for (const limit of [9, null]) {
    if (limit === null) delete recipe.stages.draft.budget;
    else recipe.stages.draft.budget = { maxTurns: limit };
    await catalog.writeBundle(recipe.id, { ...bundle, source: stringify(recipe) });
    const custom = await catalog.definition(recipe.id);
    assert.equal(custom.stages[0].composition.budget?.maxTurns ?? null, limit);
    assert.equal((await catalog.definition("plan")).stages[0].composition.budget.maxTurns, 5);
  }
});
