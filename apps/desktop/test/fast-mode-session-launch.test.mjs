import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("session launch sends Fast mode only for a model the user allowed it on (ADR 0334)", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.fast-mode-launch-test-"));
  const priorHome = process.env.HOME;
  process.env.HOME = temp;
  try {
    const bundleDir = join(temp, "bundle");
    await build({
      entryPoints: [join(root, "apps/desktop/electron/main/runtime/session-launch.ts")],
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
    const { createSessionLaunchRuntime } = await import(pathToFileURL(join(bundleDir, "session-launch.js")).href);
    const provider = {
      id: "openai-provider",
      name: "OpenAI",
      authKind: "none",
      apiStyle: "responses",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      defaultModelId: "allowed-model",
      models: [],
    };
    const allowed = new Set(["allowed-model"]);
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
        ...(allowed.has(modelId) ? { fastModeAllowed: true } : {}),
      }),
      effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
      normalizeThinkingLevel: () => "off",
    });
    const resolve = async (modelId, fastMode, fastModeTier) => {
      const { sidecarParams } = await launchRuntime.resolveAgentRuntimeLaunch(
        "session-fixture",
        {
          providerId: provider.id,
          modelId,
          ...(fastMode === undefined ? {} : { fastMode }),
          ...(fastModeTier === undefined ? {} : { fastModeTier }),
        },
        { defaultProviderId: provider.id, defaultModelId: modelId, defaultMode: "agent" },
      );
      return sidecarParams;
    };
    const launch = async (modelId, fastMode) => (await resolve(modelId, fastMode)).fastMode;

    assert.equal(await launch("allowed-model", true), true);
    assert.equal(await launch("allowed-model", false), false);
    assert.equal(await launch("allowed-model", undefined), false);
    assert.equal(await launch("other-model", true), false);

    // `/ultrafast` rides the same switch and opt-in; only the tier changes (#2507).
    const ultra = await resolve("allowed-model", true, "ultrafast");
    assert.equal(ultra.fastMode, true);
    assert.equal(ultra.fastModeTier, "ultrafast");
    assert.equal((await resolve("other-model", true, "ultrafast")).fastMode, false);
    assert.equal((await resolve("allowed-model", true, undefined)).fastModeTier, "fast");
    assert.equal((await resolve("allowed-model", true, "turbo")).fastModeTier, "fast");
  } finally {
    process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});
