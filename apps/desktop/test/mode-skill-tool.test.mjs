import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const hostName = process.platform === "win32" ? "pi-desktop-host-core.exe" : "pi-desktop-host-core";
const hostBinary = process.env.PI_DESKTOP_HOST_BIN ||
  fileURLToPath(new URL(`../../../target/debug/${hostName}`, import.meta.url));

async function writeSkill(root, name, body) {
  const dir = join(root, "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n\n${body}\n`);
}

test("the Skill handler checks plugin project activation before loading its body", async () => {
  const { createSkillTool } = await import("../electron/main/runtime/skill-tool.ts");
  const id = "demo.plugin/workflow";
  let enabled = true;
  let reads = 0;
  const tool = createSkillTool({
    sessionProjects: new Map([["a", "/project-a"], ["b", "/project-b"]]),
    plugins: {
      getSkills: () => [{ id, pluginId: "demo.plugin" }],
      loadSkillBody: () => {
        reads++;
        return { id, name: "Workflow", body: "A-only instructions.", location: "/project-a/SKILL.md" };
      },
    },
    pluginActiveInProject: (_, project) => enabled && project === "/project-a",
    activeUserSkills: async () => [],
    loadUserSkillBody: async () => null,
    disabledBuiltinSkills: async () => [],
  });
  assert.equal((await tool({ args: { id }, sessionId: "b" })).ok, false);
  assert.equal(reads, 0);
  assert.equal((await tool({ args: { id }, sessionId: "a" })).ok, true);
  enabled = false;
  assert.equal((await tool({ args: { id }, sessionId: "a" })).ok, false);
  assert.equal(reads, 1);
});

test("a disabled mode still has manageable private skills, but Skill cannot load them", async (t) => {
  const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
  const { createModeSkillRuntime } = await import("../electron/main/runtime/mode-skills.ts");
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "mode-skill-availability-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const catalog = createModeCatalogService({ dir });
  await catalog.writeBundle("focused", {
    source: "name: focused\npermission: agent\npromptFile: prompt.md\n",
    prompt: "Test mode instructions.\n",
    agents: {},
  });
  await writeSkill(join(dir, "focused"), "steps", "Mode instructions.");
  const skills = createModeSkillRuntime({
    catalog,
    getHost: () => ({ call: async () => ({ session: { mode: "focused" } }) }),
  });
  const id = "mode:focused/steps";
  assert.deepEqual((await skills.catalog("focused")).map((skill) => skill.id), [id]);
  assert.equal((await skills.loadForSession(id, "session")).body, "Mode instructions.");
  await catalog.setEnabled("focused", false);
  assert.deepEqual(await skills.list("focused"), [{ id: "steps", name: "steps", enabled: true }]);
  await assert.rejects(skills.catalog("focused"), { errorCode: "MODE_DISABLED" });
  await assert.rejects(skills.loadForSession(id, "session"), { errorCode: "MODE_DISABLED" });
});

test("Desktop lists and loads mode, project and global skills independently", {
  skip: !existsSync(hostBinary) && "build Host or set PI_DESKTOP_HOST_BIN",
}, async (t) => {
  const { Host } = await import("../../../scripts/e2e/host.mjs");
  const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
  const { createModeSkillRuntime, enabledModeSkillsOrNone } = await import("../electron/main/runtime/mode-skills.ts");
  const { readModeSkillsState, saveModeBundleSettings } = await import("../electron/main/runtime/mode-bundle-settings.ts");
  const { createComposerCommandService } = await import("../electron/main/ipc/composer-ipc.ts");
  const { createSessionLaunchRuntime } = await import("../electron/main/runtime/session-launch.ts");
  const { createSkillTool } = await import("../electron/main/runtime/skill-tool.ts");
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "mode-skill-tool-"));
  const globalRoot = join(root, "global-agents");
  const projectA = join(root, "project-a");
  const projectB = join(root, "project-b");
  const modeRoot = join(root, "modes");
  const home = join(root, "home");
  const dataDir = join(root, "data");
  const host = new Host(hostBinary, dataDir, {
    quiet: true,
    env: { PI_DESKTOP_AGENTS_DIR: globalRoot, HOME: home, USERPROFILE: home },
  });
  t.after(async () => {
    await host.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(home);
  // Launch also resolves global instructions and subagents; isolate those reads.
  for (const key of ["HOME", "USERPROFILE"]) {
    const previous = process.env[key];
    process.env[key] = home;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  await Promise.all([
    writeSkill(globalRoot, "shared", "Global instructions."),
    writeSkill(globalRoot, "global-off", "Disabled global instructions."),
    writeSkill(join(projectA, ".agents"), "project-a", "Project A instructions."),
    writeSkill(join(projectA, ".agents"), "project-off", "Disabled project instructions."),
    writeSkill(join(projectB, ".agents"), "project-b", "Project B instructions."),
  ]);
  const catalog = createModeCatalogService({ dir: modeRoot });
  for (const name of ["focused", "empty", "other"]) {
    await catalog.writeBundle(name, {
      source: `name: ${name}\npermission: agent\npromptFile: prompt.md\n`,
      prompt: "Test mode instructions.\n",
      agents: {},
    });
  }
  await Promise.all([
    writeSkill(join(modeRoot, "focused"), "shared", "Mode instructions."),
    writeSkill(join(modeRoot, "focused"), "mode-off", "Disabled mode instructions."),
    writeSkill(join(modeRoot, "other"), "private", "Another mode's instructions."),
  ]);
  await saveModeBundleSettings(catalog, "focused", { disabledSkills: ["mode-off"] });
  await host.start();
  await host.call("skills.setEnabled", { id: "global-off", level: "global", enabled: false });
  await host.call("skills.setEnabled", {
    id: "project-off", level: "project", projectPath: projectA, enabled: false,
  });

  const sessionProjects = new Map();
  const provider = { id: "fixture", name: "Fixture", authKind: "none", defaultModelId: "test", models: [] };
  const hostPort = {
    isAvailable: () => true,
    call: (method, params) => method === "providers.list" ? { providers: [provider] } :
      method === "providers.getSecret" ? {} : host.call(method, params),
  };
  const modeSkills = createModeSkillRuntime({ catalog, getHost: () => hostPort });
  const plugins = {
    listLoaded: () => [], getSkills: () => [], getCommands: () => [], getTools: () => [], getAgentExtensions: () => [],
  };
  const pluginActiveInProject = () => true;
  const launch = createSessionLaunchRuntime({
    runtimeState: { host: hostPort, sidecar: { setVendorAuthBindings() {} } },
    logger: { app() {} }, userMcp: { setRecords() {}, toolsForProject: async () => [] },
    sessionProjects, dataDir, plugins, pluginActiveInProject,
    modelsDevCatalog: { async ensureLoaded() {}, configureAccount() {}, findModel() {} },
    vendorOAuth: {}, getWorkspacePath: () => null, bindingForModel: () => undefined,
    normalizeThinkingLevel: () => "off",
    getModeSkills: (mode) => enabledModeSkillsOrNone(catalog, mode),
  });
  const composer = createComposerCommandService({
    plugins, pluginActiveInProject, activeUserSkills: launch.activeUserSkills,
    modeSkills: modeSkills.catalog, disabledBuiltinSkills: launch.disabledBuiltinSkills,
    agentExtensions: { allCommands: () => [] }, loadComposerTemplatesCached: async () => [],
  });
  const tool = createSkillTool({
    plugins, pluginActiveInProject, sessionProjects, activeUserSkills: launch.activeUserSkills,
    loadUserSkillBody: launch.loadUserSkillBody, loadModeSkillBody: modeSkills.loadForSession,
    disabledBuiltinSkills: launch.disabledBuiltinSkills,
  });
  async function createSession(projectPath, mode) {
    const { session } = await host.call("session.create", {
      title: "Skill test", projectPath, mode, modeSnapshot: await catalog.definition(mode),
    });
    return session;
  }
  const a = await createSession(projectA, "focused");
  const b = await createSession(projectB, "empty");
  const ids = (list) => list.filter((id) => id && !id.startsWith("pi-desktop/")).sort();
  async function checkList(session, expected) {
    const runtime = await launch.resolveAgentRuntimeLaunch(session.id, session, {});
    assert.deepEqual(ids(runtime.sidecarParams.pluginSkills.map(({ id }) => id)), expected);
    const menu = await composer.buildComposerCommands(session.projectPath, { mode: session.mode });
    assert.deepEqual(ids(menu.map(({ skillId }) => skillId)), expected);
  }
  async function load(session, id, body) {
    const result = await tool({ sessionId: session.id, args: { id } });
    if (body === undefined) {
      assert.equal(result.ok, false, `${id} unexpectedly loaded: ${result.content}`);
      assert.equal(result.isError, true);
    } else {
      assert.equal(result.ok, true, result.content);
      assert.ok(result.content.endsWith(`\n\n${body}`), result.content);
    }
    return result;
  }

  assert.deepEqual((await readModeSkillsState(catalog, "focused")).skills, [
    { id: "mode-off", name: "mode-off", enabled: false },
    { id: "shared", name: "shared", enabled: true },
  ]);
  const modeId = "mode:focused/shared";
  await checkList(a, [modeId, "project-a", "shared"]);
  await checkList(b, ["project-b", "shared"]);
  await load(a, modeId, "Mode instructions.");
  await load(a, "project-a", "Project A instructions.");
  await load(a, "shared", "Global instructions.");
  await load(b, "shared", "Global instructions.");
  await load(b, "project-b", "Project B instructions.");
  for (const id of ["mode:other/private", "mode:focused/mode-off", "global-off", "project-off", "project-b"]) {
    await load(a, id);
  }
  await load(b, "project-a");
  await load(b, modeId);

  // Disable a discovered entry and then its mode while the launch still has
  // the original catalog. Neither change may disable its same-named global.
  await saveModeBundleSettings(catalog, "focused", { disabledSkills: ["mode-off", "shared"] });
  await load(a, modeId);
  await load(a, "shared", "Global instructions.");
  await saveModeBundleSettings(catalog, "focused", { disabledSkills: [] });
  await catalog.setEnabled("focused", false);
  assert.match((await load(a, modeId)).content, /mode "focused" is disabled/i);
  await checkList(a, ["project-a", "shared"]);
  await load(a, "shared", "Global instructions.");
});
