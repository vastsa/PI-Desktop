import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

// ADR 0329: an isolated session reads files (AGENTS.md) from its worktree while
// project-keyed configuration (group instructions, memory) stays on the project.
test("an isolated session launches in its worktree with its project's configuration", async (t) => {
  const temp = await mkdtemp(join(root, "apps/desktop/.isolated-launch-test-"));
  const priorHome = process.env.HOME;
  process.env.HOME = temp;
  try {
    const project = join(temp, "project");
    const worktree = join(temp, "worktrees", "project-1", "s1");
    await mkdir(project, { recursive: true });
    await mkdir(worktree, { recursive: true });
    await writeFile(join(project, "AGENTS.md"), "MAIN CHECKOUT RULES\n");
    await writeFile(join(worktree, "AGENTS.md"), "SESSION BRANCH RULES\n");

    const bundleDir = join(temp, "bundle");
    await build({
      stdin: {
        contents: `export { createSessionLaunchRuntime } from "./runtime/session-launch";
          export { setActiveRemoteHostsBoot } from "./bootstrap/remote-hosts";`,
        resolveDir: join(root, "apps/desktop/electron/main"),
      },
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
    const { createSessionLaunchRuntime, setActiveRemoteHostsBoot } = await import(pathToFileURL(join(bundleDir, "stdin.js")).href);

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
    const remote = { hostKey: "paired", path: "/srv/repo" };
    const remoteProject = "remote-project:fixture";
    const metadata = { id: "review", name: "review", path: ".agents/skills/review/SKILL.md", sizeBytes: 12 };
    const global = { ...metadata, level: "global", enabled: true, path: join(temp, "review.md") };
    await writeFile(global.path, "LOCAL ONLY");
    const groupContextPaths = [];
    const mcpCalls = [];
    let locationAvailable = true;
    const host = {
      isAvailable: () => true,
      async call(method, input) {
        if (method === "commandShells.list") {
          const shell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        }
        if (method === "providers.list") return { providers: [provider] };
        if (method === "providers.getSecret") return { value: "" };
        if (method === "skills.disabledBuiltins") return { disabled: [] };
        if (method === "skills.active") return { skills: [global] };
        if (method === "skills.list") return { skills: [] };
        if (method === "skills.remoteBinding") return { remote };
        if (method === "skills.remoteCatalog") {
          assert.equal(input.projectPath, remoteProject);
          const project = input.skills.map((item) => ({ ...item, level: "project", enabled: true, projectPath: remoteProject }));
          return { active: project.length ? project : [global], project };
        }
        if (method === "skills.read") return { skill: global, body: "LOCAL ONLY" };
        if (method === "mcp.active" || method === "mcp.list") {
          mcpCalls.push({ method, input });
          return { servers: [] };
        }
        if (method === "agents.active") return { subagents: [] };
        if (method === "agents.disabledBuiltins") return { disabled: [] };
        if (method === "worktree.location") {
          assert.deepEqual(input, { sessionId: "session-fixture" });
          if (!locationAvailable) throw new Error("the isolated worktree folder no longer exists");
          return { path: worktree };
        }
        if (method === "project.group.context") {
          groupContextPaths.push(input.path);
          return {
            context: {
              roots: [{ path: project }, { path: join(temp, "other-root") }],
              instructions: "GROUP NOTES",
              memory: { content: "PROJECT MEMORY" },
            },
          };
        }
        throw new Error("Unexpected fixture Host method: " + method);
      },
    };
    const sessionProjects = new Map();
    const mcpRoots = [];
    const launchRuntime = createSessionLaunchRuntime({
      runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
      logger: { app() {} },
      userMcp: {
        setRecords(_records, projectPath, options) {
          mcpRoots.push({ setRecords: projectPath ?? null, remote: options?.remote });
        },
        async toolsForProject(projectPath) {
          mcpRoots.push({ toolsForProject: projectPath ?? null });
          return [];
        },
      },
      plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
      sessionProjects,
      dataDir: temp,
      vendorOAuth: { async bindingFor() { return undefined; } },
      modelsDevCatalog: { async ensureLoaded() {}, configureAccount() {}, findModel() { return undefined; } },
      getWorkspacePath: () => null,
      pluginActiveInProject: () => true,
      bindingForModel: () => undefined,
      effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
      normalizeThinkingLevel: () => "off",
    });
    const settings = { defaultProviderId: provider.id, defaultModelId: provider.defaultModelId };
    const launch = (session) =>
      launchRuntime.resolveAgentRuntimeLaunch(
        "session-fixture",
        { providerId: provider.id, modelId: provider.defaultModelId, projectPath: project, ...session },
        settings,
      );
    const text = (instructions) => JSON.stringify(instructions?.entries ?? []);

    const isolated = await launch({ worktree: { branch: "pi-desktop/s1", status: "active" } });
    assert.equal(isolated.projectPath, project);
    assert.equal(isolated.workspaceRoot, worktree);
    assert.equal(isolated.sidecarParams.projectPath, project);
    assert.equal(isolated.sidecarParams.workspaceRoot, worktree);
    const isolatedText = text(isolated.sidecarParams.projectInstructions);
    assert.match(isolatedText, /SESSION BRANCH RULES/);
    assert.doesNotMatch(isolatedText, /MAIN CHECKOUT RULES/);
    assert.match(isolatedText, /GROUP NOTES/);
    assert.doesNotMatch(isolatedText, /Additional root/);
    assert.equal(isolated.sidecarParams.projectMemory, "PROJECT MEMORY");
    assert.deepEqual(groupContextPaths, [project]);

    const ordinary = await launch({});
    assert.equal(ordinary.workspaceRoot, undefined);
    assert.equal("workspaceRoot" in ordinary.sidecarParams, false);
    const ordinaryText = text(ordinary.sidecarParams.projectInstructions);
    assert.match(ordinaryText, /MAIN CHECKOUT RULES/);
    assert.match(ordinaryText, /Additional root/);

    await t.test("remote project advertises only metadata and reads the selected source on demand", async () => {
      const requests = [];
      let offline = false;
      let listed = [metadata];
      setActiveRemoteHostsBoot({
        workspaceCommandShell: async () => ({ id: "bash", label: "Bash", dialect: "posix" }),
        async workspaceFiles(key, input) {
          assert.equal(key, remote.hostKey);
          assert.equal(input.path, remote.path);
          requests.push(input.operation);
          if (offline) throw new Error("disconnected");
          if (input.operation === "instructions") return { entries: [] };
          if (input.operation === "skills.list") return { skills: listed };
          assert.deepEqual(input, { operation: "skills.read", id: metadata.id, path: remote.path });
          return { skill: listed[0] ?? null, body: listed.length ? "REMOTE ONLY" : null };
        },
      });
      const load = () => launchRuntime.loadUserSkillBody("review", remoteProject, "session-fixture");
      try {
        const rootsBefore = mcpRoots.length;
        const callsBefore = mcpCalls.length;
        const result = await launch({ projectPath: remoteProject, remoteWorkspace: remote });
        // #3351: a remote project keeps its identity for MCP scope while the
        // runtime runs its stdio servers from home instead of that identity.
        assert.deepEqual(mcpRoots.slice(rootsBefore), [
          { setRecords: remoteProject, remote: true },
          { toolsForProject: remoteProject },
        ]);
        assert.deepEqual(mcpCalls.slice(callsBefore), [
          { method: "mcp.active", input: { projectPath: remoteProject } },
        ]);
        assert.ok(requests.includes("skills.list"));
        assert.ok(!requests.includes("skills.read"));
        const published = result.sidecarParams.pluginSkills.filter((item) => item.id === "review");
        assert.deepEqual(published, [{ id: "review", name: "review", description: undefined }]);
        // Nothing is readable until the Host admits the launch's turn.
        await assert.rejects(load(), /NO_LONGER_AVAILABLE/);
        result.publishSkillSources("turn-fixture");
        assert.equal(sessionProjects.get("session-fixture"), remoteProject,
          "an admitted remote turn registers its project identity for tool dispatch");
        assert.equal((await load()).body, "REMOTE ONLY");
        offline = true;
        await assert.rejects(load());
        offline = false;
        assert.equal((await load()).body, "REMOTE ONLY");
        listed = [];
        await assert.rejects(load());
        listed = [metadata];
        sessionProjects.delete("session-fixture");
        await assert.rejects(load());

        // The voice classifier borrows the running session's id for a one-shot
        // request without its project. It must not re-register the session,
        // or the running turn's Skill tool loses its remote project.
        const running = await launch({ projectPath: remoteProject, remoteWorkspace: remote });
        running.publishSkillSources("turn-running");
        assert.equal((await load()).body, "REMOTE ONLY");
        const classifier = await launchRuntime.resolveAgentRuntimeLaunch(
          "session-fixture",
          { providerId: provider.id, modelId: provider.defaultModelId },
          settings,
          { registerSession: false },
        );
        assert.equal(classifier.publishSkillSources, undefined);
        assert.equal(sessionProjects.get("session-fixture"), remoteProject);
        assert.equal((await load()).body, "REMOTE ONLY");
      } finally { setActiveRemoteHostsBoot(null); }
    });

    await t.test("a legacy remote session keeps its directory identity without a local scan", async () => {
      const legacyProject = "/srv/legacy/repo";
      const legacyRemote = { hostKey: "paired", path: legacyProject };
      setActiveRemoteHostsBoot({
        workspaceCommandShell: async () => ({ id: "bash", label: "Bash", dialect: "posix" }),
        async workspaceFiles() {
          return { entries: [] };
        },
      });
      try {
        const rootsBefore = mcpRoots.length;
        const callsBefore = mcpCalls.length;
        const legacy = await launch({ projectPath: legacyProject, remoteWorkspace: legacyRemote });
        // #3351: a legacy remote session's directory is a scope identity, and
        // host-core lists only global servers for it: no local directory scan.
        assert.deepEqual(mcpRoots.slice(rootsBefore), [
          { setRecords: legacyProject, remote: true },
          { toolsForProject: legacyProject },
        ]);
        assert.deepEqual(mcpCalls.slice(callsBefore), [
          { method: "mcp.list", input: { level: "global", projectPath: legacyProject } },
        ]);
        assert.equal(legacy.projectPath, legacyProject);
        legacy.publishSkillSources("turn-legacy");
        assert.equal(sessionProjects.get("session-fixture"), legacyProject,
          "an admitted legacy remote turn registers the same identity MCP used");
      } finally { setActiveRemoteHostsBoot(null); }
    });

    locationAvailable = false;
    await assert.rejects(
      launch({ worktree: { branch: "pi-desktop/s1", status: "missing" } }),
      /no longer exists/,
    );
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});
