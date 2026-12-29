import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("session launch forwards normalized baseMode into sidecarParams so Goal+PTC enables usesPtc()", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.goal-ptc-launch-test-"));
  const priorHome = process.env.HOME;
  process.env.HOME = temp;
  try {
    const launchDir = join(temp, "launch");
    const modeStateBundle = join(temp, "mode-state.mjs");
    await Promise.all([
      // Split output keeps the Electron certificate-retry chunk lazy: the entry
      // chunk never imports `electron`, so plain Node can load the production
      // launch code without an app runtime.
      build({
        entryPoints: [join(root, "apps/desktop/electron/main/runtime/session-launch.ts")],
        outdir: launchDir,
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        splitting: true,
        nodePaths: [join(root, "apps/desktop/node_modules")],
      }),
      build({
        entryPoints: [join(root, "packages/agent-runtime/src/modes/mode-state.ts")],
        outfile: modeStateBundle,
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        nodePaths: [join(root, "packages/agent-runtime/node_modules")],
      }),
    ]);

    const { createSessionLaunchRuntime } = await import(pathToFileURL(join(launchDir, "session-launch.js")).href);
    const { RuntimeModeState } = await import(pathToFileURL(modeStateBundle).href);

    const provider = {
      id: "openai-provider",
      name: "OpenAI",
      authKind: "none",
      apiStyle: "responses",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      defaultModelId: "fixture-model",
      models: [],
    };
    const host = {
      isAvailable: () => true,
      async call(method) {
        if (method === "commandShells.list") {
          const shell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        }
        if (method === "providers.list") return { providers: [provider] };
        if (method === "providers.getSecret") return { value: "" };
        if (method === "skills.disabledBuiltins") return { disabled: [] };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "agents.active") return { subagents: [] };
        if (method === "agents.disabledBuiltins") return { disabled: [] };
        if (method === "modes.get") return { run: null };
        throw new Error("Unexpected fixture Host method: " + method);
      },
    };
    const launchRuntime = createSessionLaunchRuntime({
      runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
      logger: { app() {} },
      userMcp: { setRecords() {}, async toolsForProject() { return []; } },
      plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
      sessionProjects: new Map(),
      dataDir: temp,
      vendorOAuth: { async bindingFor() { return undefined; } },
      modelsDevCatalog: { async ensureLoaded() {}, configureAccount() {}, findModel() { return undefined; } },
      getWorkspacePath: () => null,
      pluginActiveInProject: () => true,
      bindingForModel: (_provider, modelId) => ({
        id: modelId,
        contextWindow: 128_000,
        maxTokens: 8_192,
        thinkingLevels: [],
        defaultThinkingLevel: null,
      }),
      effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
      normalizeThinkingLevel: () => "off",
    });

    const goalDef = {
      id: "goal",
      name: "Goal",
      builtin: true,
      stages: [{ id: "work", name: "Work", permission: "agent", prompt: "Work" }],
    };

    const goalPtc = await launchRuntime.resolveAgentRuntimeLaunch(
      "session-goal-ptc",
      { providerId: provider.id, modelId: "fixture-model", mode: "goal", baseMode: "ptc" },
      { defaultProviderId: provider.id, defaultModelId: "fixture-model", defaultMode: "agent" },
    );
    assert.equal(goalPtc.sidecarParams.mode, "goal");
    assert.equal(goalPtc.sidecarParams.baseMode, "ptc");
    const ptcState = new RuntimeModeState(goalPtc.sidecarParams.mode, goalDef, {
      baseMode: goalPtc.sidecarParams.baseMode,
    });
    assert.equal(ptcState.goalUsesPtc, true);
    assert.equal(ptcState.usesPtc(), true);

    const goalAgent = await launchRuntime.resolveAgentRuntimeLaunch(
      "session-goal-agent",
      { providerId: provider.id, modelId: "fixture-model", mode: "goal", baseMode: "agent" },
      { defaultProviderId: provider.id, defaultModelId: "fixture-model", defaultMode: "agent" },
    );
    assert.equal(goalAgent.sidecarParams.mode, "goal");
    assert.equal(goalAgent.sidecarParams.baseMode, "agent");
    const agentState = new RuntimeModeState(goalAgent.sidecarParams.mode, goalDef, {
      baseMode: goalAgent.sidecarParams.baseMode,
    });
    assert.equal(agentState.goalUsesPtc, false);
    assert.equal(agentState.usesPtc(), false);

    // Legacy / PTC-only session without explicit baseMode still normalizes to ptc.
    const ptcOnly = await launchRuntime.resolveAgentRuntimeLaunch(
      "session-ptc-only",
      { providerId: provider.id, modelId: "fixture-model", mode: "ptc" },
      { defaultProviderId: provider.id, defaultModelId: "fixture-model", defaultMode: "agent" },
    );
    assert.equal(ptcOnly.sidecarParams.baseMode, "ptc");
  } finally {
    process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});
