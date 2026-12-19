import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { saveModeBundleSettings } = await import("../electron/main/runtime/mode-bundle-settings.ts");
const { createModeSkillRuntime, enabledModeSkills, loadModeSkillDocument } = await import("../electron/main/runtime/mode-skills.ts");

const locked = { errorCode: "MODE_DEFINITION_INVALID" };
const legacyPlan = (prompt) => `---\nname: plan\npermission: contract\n---\n${prompt}\n`;
const goal = "name: goal\nlabel: Personal Goal\npromptFile: prompt.md\nbudget: { maxTurns: 11 }\nartifacts:\n  evidence:\n    path: 'reports/{{run.id}}.md'\n    template: templates/evidence.md\nstages:\n  work:\n    loop: true\n    exit:\n      - require: artifact:evidence\n";

async function modeDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), "legacy-builtin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    open: (composedBuiltins = true) => createModeCatalogService({ dir, composedBuiltins }),
    async put(relative, source) {
      const file = join(dir, relative);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, source);
      return file;
    },
  };
}

async function row(catalog, id) {
  const rows = (await catalog.catalog()).modes.filter((entry) => entry.id === id);
  assert.equal(rows.length, 1);
  return rows[0];
}

test("an ordinary installation has no migration metadata or writable builtin", async (t) => {
  const { dir, open } = await modeDirectory(t);
  const catalog = open();
  assert.equal((await row(catalog, "agent")).override, undefined);
  assert.equal(await catalog.isShippedBuiltin("agent"), true);
  await assert.rejects(catalog.write("agent", "A new Agent.", "legacy"), locked);
  await assert.rejects(catalog.selectBuiltin("agent", "builtin", "stale"));
  assert.deepEqual(await readdir(dir), []);
});

test("legacy YAML wins, keeps its workflow and skills, and supports persistent choices with dependency notices", async (t) => {
  const { dir, open, put } = await modeDirectory(t);
  const manifest = await put("goal/mode.yaml", goal);
  const markdown = await put("goal/mode.md", "Do not load or remove the shadow document.\n");
  await put("goal/prompt.md", "My exact Goal prompt.\n");
  await put("goal/templates/evidence.md", "# Evidence\n");
  await put("goal/skills/private/SKILL.md", "---\nname: private\ndescription: My skill.\n---\nPrivate instructions.\n");

  const notices = [];
  const catalog = createModeCatalogService({ dir, composedBuiltins: true, onChanged: (value) => notices.push(value) });
  const initial = await row(catalog, "goal");
  const info = initial.override;
  assert.equal(initial.filePath, manifest);
  assert.equal(initial.readOnly, undefined);
  assert.equal(info.status, "valid");
  assert.match(info.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(info.selection, "legacy");
  assert.equal(info.notice, true);
  assert.deepEqual(info.legacy, { maxTurns: 11, maxTokens: null });
  const old = await open(false).definition("goal");
  assert.deepEqual(await catalog.definition("goal"), old);
  assert.deepEqual(await catalog.snapshotFor("goal"), old);
  assert.equal((await catalog.read("goal")).source, goal);
  assert.equal((await catalog.readBundle("goal")).prompt, "My exact Goal prompt.\n");
  assert.equal(await catalog.isShippedBuiltin("goal"), false);
  assert.deepEqual((await enabledModeSkills(catalog, "goal")).map(({ id }) => id), ["mode:goal/private"]);
  assert.match((await loadModeSkillDocument(catalog, "goal", "mode:goal/private")).body, /Private instructions/);
  const runtime = createModeSkillRuntime({ catalog, getHost: () => ({
    call: async method => method === "session.get" ? { session: { mode: "goal" } }
      : { run: { modeId: "goal", activeTurnId: "turn", composition: {} } },
  }) });
  await assert.rejects(runtime.loadForSession("mode:goal/private", "frozen"), { errorCode: "MODE_SKILL_NOT_FOUND" });

  await catalog.selectBuiltin("goal", "legacy", info.fingerprint);
  assert.equal((await row(open(), "goal")).override.notice, false);
  await put("goal/prompt.md", "Only the companion prompt changed.\n");
  const changed = (await row(catalog, "goal")).override;
  assert.notEqual(changed.fingerprint, info.fingerprint);
  assert.equal(changed.notice, true);
  await assert.rejects(catalog.selectBuiltin("goal", "builtin", info.fingerprint));
  await catalog.selectBuiltin("goal", "builtin", changed.fingerprint);
  const restarted = open();
  assert.equal((await row(restarted, "goal")).override.notice, false);
  assert.equal((await row(restarted, "goal")).readOnly, true);
  assert.equal((await restarted.definition("goal")).version, 2);
  assert.equal(await restarted.isShippedBuiltin("goal"), true);
  assert.equal(notices.at(-1).modes.find(({ id }) => id === "goal").override.selection, "builtin");
  assert.deepEqual(await enabledModeSkills(restarted, "goal"), []);
  await assert.rejects(loadModeSkillDocument(restarted, "goal", "mode:goal/private"), { errorCode: "MODE_SKILL_NOT_FOUND" });

  await put("goal/templates/evidence.md", "# Changed companion template\n");
  const updated = (await row(restarted, "goal")).override;
  assert.equal(updated.selection, "builtin");
  assert.equal(updated.notice, true);
  assert.notEqual(updated.fingerprint, changed.fingerprint);
  await restarted.selectBuiltin("goal", "legacy", updated.fingerprint);
  assert.equal((await restarted.definition("goal")).composition, undefined);
  assert.equal((await restarted.definition("goal")).artifacts[0].template, "# Changed companion template\n");
  assert.equal(await readFile(manifest, "utf8"), goal);
  assert.match(await readFile(markdown, "utf8"), /shadow document/);
  assert.equal((await row(restarted, "agent")).override, undefined);
  assert.equal((await row(restarted, "plan")).override, undefined);
  assert.deepEqual(await readdir(join(dir, ".builtin-overrides")), ["mode-goal.json"]);
});

test("invalid and unreadable legacy files block a builtin until the user explicitly changes selection", async (t) => {
  const { dir, open, put } = await modeDirectory(t);
  await put("plan/mode.md", legacyPlan("Do not fall through to this Markdown file."));
  const manifest = await put("plan/mode.yaml", "name: plan\npermission: contract\npromptFile: missing.md\n");
  const catalog = open();
  const first = await row(catalog, "plan");
  assert.equal(first.override.selection, "legacy");
  assert.equal(first.override.status, "invalid");
  assert.equal(first.available, false);
  assert.equal(await catalog.definition("plan"), undefined);
  await assert.rejects(catalog.assertEnabled("plan"), { errorCode: "MODE_NOT_FOUND" });
  await catalog.assertAvailability("plan"); // A frozen workflow checks only availability.
  await assert.rejects(catalog.snapshotFor("plan"), { errorCode: "MODE_NOT_FOUND" });
  await assert.rejects(catalog.selectBuiltin("plan", "legacy", first.override.fingerprint), locked);
  assert.ok((await catalog.catalog()).diagnostics.some(({ filePath, errors }) => filePath === manifest && errors.some((e) => /promptFile: .*not found/.test(e))));
  await catalog.selectBuiltin("plan", "builtin", first.override.fingerprint);
  assert.equal((await open().definition("plan")).version, 2);

  await rm(manifest);
  await mkdir(join(dir, "plan/mode.yaml")); // A present but unreadable entry, even as an administrator.
  const unreadable = await row(catalog, "plan");
  assert.equal(unreadable.override.selection, "builtin");
  assert.equal(unreadable.override.status, "invalid");
  assert.equal(unreadable.override.notice, true);
  assert.notEqual(unreadable.override.fingerprint, first.override.fingerprint);
  assert.equal((await catalog.definition("plan")).version, 2);
  assert.equal((await open(false).definition("plan")).source, "builtin");
});

test("active legacy documents are editable in place only; switching and settings never delete or convert them", async (t) => {
  const { open, put } = await modeDirectory(t);
  const file = await put("plan/mode.md", legacyPlan("My Plan."));
  const yaml = await put("goal/mode.yaml", goal);
  const markdown = await put("goal/mode.md", "Keep the shadow.\n");
  await put("goal/prompt.md", "Prompt.\n");
  await put("goal/templates/evidence.md", "# Evidence\n");
  const catalog = open();
  assert.equal((await catalog.read("plan")).filePath, file);
  assert.deepEqual(await enabledModeSkills(catalog, "plan"), []);
  const replacement = legacyPlan("Updated Plan.");
  await catalog.write("plan", replacement, "legacy");
  assert.equal(await readFile(file, "utf8"), replacement);
  const shipped = await createModeCatalogService({ dir: join(dirname(dirname(file)), "fresh"), composedBuiltins: true }).readBundle("plan");
  assert.equal((await catalog.validate("plan", shipped.source, shipped)).ok, false);
  await assert.rejects(catalog.writeBundle("plan", shipped), locked);
  await assert.rejects(catalog.write("plan", shipped.source), locked);
  await assert.rejects(catalog.remove("plan"), locked);
  await assert.rejects(catalog.write("plan", replacement, "legacy", { createOnly: true }), { errorCode: "MODE_ALREADY_EXISTS" });
  const goalBundle = await catalog.readBundle("goal");
  const versioned = { ...goalBundle, source: `version: 3\n${goal}` };
  assert.equal((await catalog.validate("goal", versioned.source, versioned)).ok, false);
  await assert.rejects(catalog.writeBundle("goal", versioned), locked);
  await assert.rejects(catalog.write("goal", versioned.source), locked);
  const commented = `# Keep this legacy manifest.\n${goal}`;
  assert.equal((await catalog.validate("goal", commented)).ok, true);
  await catalog.write("goal", commented);
  assert.equal(await readFile(yaml, "utf8"), commented);
  assert.equal((await catalog.readBundle("goal")).prompt, goalBundle.prompt);
  await assert.rejects(catalog.remove("goal"), locked);

  await saveModeBundleSettings(catalog, "goal", { disabledSkills: ["private"] });
  assert.match(await readFile(yaml, "utf8"), /disabledSkills:\n  - private/);
  assert.equal(await readFile(markdown, "utf8"), "Keep the shadow.\n");
  await assert.rejects(catalog.write("goal", replacement, "legacy"), locked);
  const active = await row(catalog, "plan");
  const switchToShipped = catalog.selectBuiltin("plan", "builtin", active.override.fingerprint);
  const concurrentEdit = assert.rejects(catalog.write("plan", legacyPlan("Do not save after switching."), "legacy"), locked);
  await Promise.all([switchToShipped, concurrentEdit]);
  await assert.rejects(saveModeBundleSettings(catalog, "plan", { disabledSkills: [] }), locked);
  assert.equal(await readFile(file, "utf8"), replacement);
});

test("a noncanonical mode cannot take a builtin ID and unsafe preference files are not followed", async (t) => {
  const { dir, open, put } = await modeDirectory(t);
  const wrongDirectory = await put("other/mode.md", legacyPlan("Not the official override folder."));
  const catalog = open();
  assert.equal((await row(catalog, "plan")).override, undefined);
  assert.ok((await catalog.catalog()).diagnostics.some(({ filePath, errors }) => filePath === wrongDirectory && errors.length));

  await put("plan/mode.md", legacyPlan("My active override."));
  const { override: { fingerprint } } = await row(catalog, "plan");
  const external = await put("external.json", JSON.stringify({ selection: "builtin", fingerprint }));
  const prefs = join(dir, ".builtin-overrides");
  await mkdir(prefs);
  await link(external, join(prefs, "mode-plan.json"));
  assert.equal((await row(catalog, "plan")).available, false);
  assert.equal(await catalog.definition("plan"), undefined);
  assert.ok((await catalog.catalog()).diagnostics.some(({ warnings }) => warnings.some((warning) => /hardlinked/.test(warning))));
  await assert.rejects(catalog.selectBuiltin("plan", "legacy", fingerprint), locked);
  assert.deepEqual(JSON.parse(await readFile(external, "utf8")), { selection: "builtin", fingerprint });

  // A damaged regular preference can be replaced only through an explicit selection.
  await rm(join(prefs, "mode-plan.json"));
  await put(".builtin-overrides/mode-plan.json", "{damaged");
  assert.equal((await row(catalog, "plan")).available, false);
  assert.equal((await row(catalog, "agent")).available, true);
  await catalog.selectBuiltin("plan", "builtin", fingerprint);
  const recovered = (await row(open(), "plan")).override;
  assert.equal(recovered.selection, "builtin");
  assert.equal(recovered.notice, false);
});

test("invalid version declarations are ignored without reading lower-priority Markdown", async (t) => {
  const { open, put } = await modeDirectory(t);
  await put("plan/mode.md", legacyPlan("Not the selected recipe."));
  const catalog = open();
  for (const source of ["version: unsupported\n", "version: [malformed\n"]) {
    await put("plan/mode.yaml", source);
    const plan = await row(catalog, "plan");
    assert.equal(plan.override, undefined);
    assert.equal(plan.readOnly, true);
    assert.equal((await catalog.definition("plan")).version, 2);
  }
});
