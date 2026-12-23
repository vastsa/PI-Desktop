import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("session launch resolves Jev credentials only for opted-in Agent and PTC modes", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.jev-launch-test-"));
  const priorHome = process.env.HOME;
  process.env.HOME = temp;
  try {
    const bundleDir = join(temp, "bundle");
    await build({
      stdin: { contents: `export * from "./session-launch"; export * from "./mode-catalog";
        export * from "./mode-skills"; export { parseUserModeDocument } from "@pi-desktop/agent-runtime";`,
        resolveDir: join(root, "apps/desktop/electron/main/runtime") },
      outdir: bundleDir,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      splitting: true,
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    // Split output keeps the Electron certificate-retry chunk lazy: the entry
    // chunk never imports `electron`, so plain Node can load the production
    // launch code without an app runtime.
    const { createSessionLaunchRuntime, createModeCatalogService, readUserModeDocuments,
      parseUserModeDocument, createModeSkillRuntime } = await import(pathToFileURL(join(bundleDir, "stdin.js")).href);
    const provider = {
      id: "fixture-provider",
      name: "Fixture provider",
      authKind: "none",
      apiStyle: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      defaultModelId: "fixture-model",
      models: [],
    };
    const keyReads = [];
    const logs = [];
    let failJevSecretRead = false;
    let disabledSkills = [];
    let ptcSnapshot;
    let validateRole;
    const host = {
      isAvailable: () => true,
      async call(method, input) {
        if (method === "session.get") return { session: { mode: "ptc" } };
        if (method === "modes.get") {
          assert.deepEqual(input, { sessionId: "session-fixture", includePtcSnapshot: true });
          return { run: null, ptcSnapshot };
        }
        if (method === "commandShells.list") {
          const shell = {
            id: "bash",
            label: "Bash",
            dialect: "posix",
            available: true,
            isDefault: true,
          };
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        }
        if (method === "providers.list") return { providers: [provider] };
        if (method === "providers.getSecret") return { value: "" };
        if (method === "skills.disabledBuiltins") return { disabled: disabledSkills };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "agents.active") return { subagents: [] };
        if (method === "agents.disabledBuiltins") return { disabled: [] };
        if (method === "secrets.getForRuntime") {
          keyReads.push(input);
          if (failJevSecretRead) throw new Error("private fixture detail");
          return { value: "jev-launch-fixture-key" };
        }
        throw new Error("Unexpected fixture Host method: " + method);
      },
    };
    const registrations = [{ fullName: "plugin_demo_echo", pluginId: "demo", description: "Echo" }];
    const serverTool = { fullName: "mcp_notes_find", serverId: "notes", binding: "notes-generation" };
    const dependencies = {
      runtimeState: {
        host,
        sidecar: { setVendorAuthBindings() {}, setRoleValidator(handler) { validateRole = handler; } },
        agentHostBridge: null,
      },
      logger: { app(...args) { logs.push(args); } },
      userMcp: { setRecords() {}, async toolsForProject() { return [serverTool]; } },
      plugins: {
        getTools: () => registrations,
        getSkills: () => [],
        listLoaded: () => [],
        getAgentExtensions: () => [],
      },
      sessionProjects: new Map(),
      dataDir: temp,
      vendorOAuth: { async bindingFor() { return undefined; } },
      modelsDevCatalog: {
        async ensureLoaded() {},
        configureAccount() {},
        findModel() { return undefined; },
      },
      getWorkspacePath: () => null,
      pluginActiveInProject: () => true,
      bindingForModel: () => undefined,
      effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
      normalizeThinkingLevel: () => "off",
    };
    const launchRuntime = createSessionLaunchRuntime(dependencies);
    const launch = async (mode, jevEnabled, extra = {}) =>
      launchRuntime.resolveAgentRuntimeLaunch(
        "session-fixture",
        { providerId: provider.id, modelId: provider.defaultModelId },
        {
          defaultProviderId: provider.id,
          defaultModelId: provider.defaultModelId,
          defaultMode: mode,
          jevEnabled,
          ...extra,
        },
      );

    // Inline visualizations are opt-in: an absent setting withholds the
    // directory, so the prompt never points the model at a card this build
    // would not render. The catalog side is covered in visualize-skill.test.mjs
    // — this bundle cannot resolve the packaged skill files.
    const defaultOff = await launch("agent", false);
    assert.equal("visualizationsDir" in defaultOff.sidecarParams, false);

    // The visualization directory follows the visualize skill (D671): a
    // disabled skill must not leave the prompt pointing at it.
    const withSkill = await launch("agent", false, { inlineVisualizations: true });
    assert.equal(
      withSkill.sidecarParams.visualizationsDir,
      join(temp, "visualizations", "session-fixture"),
    );
    disabledSkills = ["pi-desktop/visualize"];
    const withoutSkill = await launch("agent", false, { inlineVisualizations: true });
    assert.equal("visualizationsDir" in withoutSkill.sidecarParams, false);
    // The switch stays authoritative even when the skill is stored as enabled.
    const switchedOff = await launch("agent", false, { inlineVisualizations: false });
    assert.equal("visualizationsDir" in switchedOff.sidecarParams, false);
    disabledSkills = [];
    keyReads.length = 0;

    for (const mode of ["agent", "ptc"]) {
      keyReads.length = 0;
      const { sidecarParams } = await launch(mode, true, { computerUse: { enabled: true } });
      assert.equal(sidecarParams.mode, mode);
      assert.equal(sidecarParams.jevApiKey, "jev-launch-fixture-key");
      assert.equal(sidecarParams.provider.apiKey, "");
      assert.equal(sidecarParams.computerUseEnabled, true);
      assert.deepEqual(keyReads, [{ secretRef: "secret:app:typesafe-jev" }]);
    }

    keyReads.length = 0;
    const disabledAgent = await launch("agent", false);
    assert.equal("jevApiKey" in disabledAgent.sidecarParams, false);
    assert.deepEqual(keyReads, []);

    for (const mode of ["plan", "goal"]) {
      const { sidecarParams } = await launch(mode, true, { computerUse: { enabled: true } });
      assert.equal("jevApiKey" in sidecarParams, false);
      assert.equal("computerUseEnabled" in sidecarParams, false);
      assert.deepEqual(keyReads, []);
    }

    const ptc = await launch("ptc", false, { codemodeEnabled: false, computerUse: { enabled: true }, backgroundJobContinuationEnabled: true });
    assert.equal("jevApiKey" in ptc.sidecarParams, false);
    assert.deepEqual(keyReads, []);
    assert.equal(ptc.sidecarParams.mode, "ptc");
    assert.equal(ptc.sidecarParams.codemodeEnabled, true);
    assert.equal(ptc.sidecarParams.computerUseEnabled, true);
    assert.equal(ptc.sidecarParams.backgroundJobContinuationEnabled, false);
    assert.equal("codemodeEnabled" in disabledAgent.sidecarParams, false);
    const codemodeAgent = await launch("agent", false, { codemodeEnabled: true, backgroundJobContinuationEnabled: true });
    assert.equal(codemodeAgent.sidecarParams.codemodeEnabled, true);
    assert.equal(codemodeAgent.sidecarParams.backgroundJobContinuationEnabled, true);
    const bindings = result => result.sidecarParams.pluginTools.map(tool => tool.ptcBinding);
    const original = bindings(ptc);
    assert.ok(original[0]);
    assert.equal(original[1], serverTool.binding);
    assert.deepEqual(bindings(codemodeAgent), original);
    registrations[0] = { ...registrations[0] };
    const replaced = bindings(await launch("agent", false, { codemodeEnabled: true }));
    assert.notEqual(replaced[0], original[0]);
    const optedOut = await launch("agent", false, { codemodeEnabled: false });
    assert.equal("codemodeEnabled" in optedOut.sidecarParams, false);
    assert.deepEqual(bindings(optedOut), [undefined, undefined]);
    for (const mode of ["plan", "goal"]) {
      const restricted = await launch(mode, false, { codemodeEnabled: true });
      assert.equal("codemodeEnabled" in restricted.sidecarParams, false);
    }
    for (const enabled of [false, true]) {
      const custom = await launch("custom", true, { codemodeEnabled: enabled, computerUse: { enabled: true } });
      assert.equal(custom.sidecarParams.codemodeEnabled, enabled || undefined);
      assert.deepEqual(bindings(custom), enabled ? replaced : [undefined, undefined]);
      assert.equal("computerUseEnabled" in custom.sidecarParams, false);
      assert.equal("jevApiKey" in custom.sidecarParams, false);
    }

    const dir = join(temp, "modes");
    const folder = join(dir, "ptc");
    const manifest = "name: ptc\npermission: agent\npromptFile: prompt.md\nsubagents: [reader.md]\ndisabledSkills: [hidden]\n";
    await mkdir(join(folder, "skills"), { recursive: true });
    await writeFile(join(folder, "mode.yaml"), manifest);
    await writeFile(join(folder, "prompt.md"), "Historical mode.");
    await writeFile(join(folder, "reader.md"), "---\nname: reader\ndescription: Review only.\ntools: [Read]\n---\nReview only.");
    for (const id of ["visible", "hidden"]) {
      await writeFile(join(folder, "skills", `${id}.md`), `---\nname: ${id}\ndescription: Check.\n---\nCheck ${id}.`);
    }
    const [document] = await readUserModeDocuments(dir);
    const parsed = parseUserModeDocument(document, { source: "user", fallbackName: "ptc" });
    assert.ok(parsed.ok, JSON.stringify(parsed.errors));
    ptcSnapshot = JSON.parse(JSON.stringify(parsed.definition));
    const catalog = createModeCatalogService({ dir });
    const skills = createModeSkillRuntime({ catalog, getHost: () => host });
    const migrated = createSessionLaunchRuntime({ ...dependencies, getModeCatalog: () => catalog });
    const launchSaved = async () => (await migrated.resolveAgentRuntimeLaunch("session-fixture",
      { providerId: provider.id, modelId: provider.defaultModelId, mode: "ptc" },
      { jevEnabled: true, codemodeEnabled: true, computerUse: { enabled: true } })).sidecarParams;
    keyReads.length = 0;
    const saved = await launchSaved();
    assert.deepEqual(keyReads, []);
    for (const field of ["jevApiKey", "codemodeEnabled", "computerUseEnabled"]) assert.equal(field in saved, false, field);
    assert.ok(saved.pluginTools[0].ptcBinding);
    assert.deepEqual(saved.subagents.map(role => role.name), ["reader"]);
    assert.equal(await validateRole("session-fixture", "ptc", saved.subagents[0]), true);
    const privateSkills = params => params.pluginSkills.map(skill => skill.id).filter(id => id.startsWith("mode:"));
    assert.deepEqual(privateSkills(saved), ["mode:ptc/visible"]);
    const load = id => skills.loadForSession(`mode:ptc/${id}`, "session-fixture");
    assert.equal((await load("visible")).body, "Check visible.");
    await writeFile(join(folder, "mode.yaml"), manifest.replace("[hidden]", "[visible]"));
    for (const id of ["visible", "hidden"]) await assert.rejects(load(id), { errorCode: "MODE_SKILL_DISABLED" });
    await writeFile(join(folder, "mode.yaml"), `builtinOverride: ptc\n${manifest}`);
    assert.equal(await validateRole("session-fixture", "ptc", saved.subagents[0]), false);
    await assert.rejects(load("visible"));
    const replacedMode = await launchSaved();
    assert.deepEqual(replacedMode.subagents, []);
    assert.deepEqual(privateSkills(replacedMode), []);
    ptcSnapshot = undefined;
    const builtin = await launchSaved();
    assert.equal(builtin.codemodeEnabled, true);
    // Epoch 2 (D4) retires ~/.pi/modes/ builtin overrides; only persisted legacy modeSnapshots carry mode-private skills.
    assert.deepEqual(privateSkills(builtin), []);

    failJevSecretRead = true;
    const unavailable = await launch("agent", true);
    assert.equal("jevApiKey" in unavailable.sidecarParams, false);
    assert.equal(JSON.stringify(logs).includes("private fixture detail"), false);
    assert.deepEqual(logs, [[
      "session",
      "warn",
      "Jev API key could not be loaded",
      { sessionId: "session-fixture" },
    ]]);
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});
