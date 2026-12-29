import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoadedPlugin } from "../plugin-runtime";
import {
  createExpertConfirmationBroker,
  createExpertInstanceManager,
  createExpertRegistry,
  createExpertServices,
  expertPrivateToolWireName,
  validateSessionCreateExpert,
} from "./index";
import { loadSafeExpertAvatarDataUrl } from "./expert-registry";

const tempDirs: string[] = [];
function makePluginDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-expert-harden-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "skills"), { recursive: true });
  writeFileSync(join(dir, "prompt.md"), "You are a strict Rust reviewer.");
  writeFileSync(join(dir, "skills", "audit.md"), "---\nname: Rust Audit\ndescription: Checks unsafe blocks\n---\n# Audit");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function fakeLoadedPlugin(dir: string, overrides?: { permissions?: Set<string> }): LoadedPlugin {
  return {
    manifest: {
      id: "acme.rust",
      name: "Acme Rust",
      version: "2.0.0",
      main: "index.mjs",
      schemaVersion: 1,
      contributes: {
        experts: [
          {
            id: "rust-reviewer",
            label: "Rust Reviewer",
            latest: "2.0.0",
            versions: {
              "2.0.0": {
                entry: "expert-v2.mjs",
                promptFile: "prompt.md",
                baseModes: { allowed: ["agent", "ptc"], preferred: "ptc" },
                skills: ["skills/audit.md"],
                privateTools: [
                  { name: "lint_check", description: "Run v2 lint", planSafeActions: ["inspect"] },
                  { name: "secret_audit", description: "Deep audit" },
                ],
                roles: { main: { tools: ["lint_check"], skills: ["skills/audit.md"] } },
                checks: [{ id: "verify-tests", appliesTo: ["delivery", "planDraft"], required: true }],
              },
            },
          },
        ],
      },
    } as any,
    runtimeId: "rt-1",
    path: dir,
    development: false,
    permissions: overrides?.permissions ?? new Set(["agent.expert"]),
    fsPolicy: {} as any,
    legacyFs: [],
    deletes: [],
    dropGrants: new Map(),
    ready: true,
    disposing: false,
  } as unknown as LoadedPlugin;
}

describe("Security, Race, Lifecycle & Orthogonal Goal Hardening", () => {
  it("enforces agent.expert permission, project scope, skipAvatar, and strict raster/SVG/symlink avatar validation", async () => {
    const dir = makePluginDir();
    const outsideDir = mkdtempSync(join(tmpdir(), "pi-expert-outside-"));
    tempDirs.push(outsideDir);
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets", "valid.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
    writeFileSync(join(dir, "assets", "fake.png"), Buffer.from("NOT_A_PNG_FILE"));
    writeFileSync(join(dir, "assets", "fo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>');
    writeFileSync(join(dir, "assets", "ext.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><image xlink:href="https://evil.example/a.png"/></svg>');
    writeFileSync(join(dir, "assets", "anim.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="x"/></svg>');
    writeFileSync(join(outsideDir, "secret.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]));
    symlinkSync(join(outsideDir, "secret.png"), join(dir, "assets", "escape.png"));

    expect(loadSafeExpertAvatarDataUrl(dir, "assets/valid.png")).toMatch(/^data:image\/png;base64,/);
    expect(loadSafeExpertAvatarDataUrl(dir, "assets/fake.png")).toBeUndefined();
    expect(loadSafeExpertAvatarDataUrl(dir, "assets/fo.svg")).toBeUndefined();
    expect(loadSafeExpertAvatarDataUrl(dir, "assets/ext.svg")).toBeUndefined();
    expect(loadSafeExpertAvatarDataUrl(dir, "assets/anim.svg")).toBeUndefined();
    expect(loadSafeExpertAvatarDataUrl(dir, "assets/escape.png")).toBeUndefined();

    const unprivileged = fakeLoadedPlugin(dir, { permissions: new Set() });
    const unprivReg = createExpertRegistry({
      plugins: { listLoaded: () => [unprivileged], getLoaded: () => unprivileged },
      pluginActiveInProject: () => true,
    });
    expect(unprivReg.listLatestExperts("/repo")).toEqual([]);
    const unprivRes = await unprivReg.resolveSessionExpert({
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "2.0.0",
    });
    expect(unprivRes.ok).toBe(false);
    if (!unprivRes.ok) expect(unprivRes.status.reason).toBe("plugin_disabled");

    const privileged = fakeLoadedPlugin(dir);
    (privileged.manifest.contributes as any).experts[0].avatar = "assets/valid.png";
    const scopedReg = createExpertRegistry({
      plugins: { listLoaded: () => [privileged], getLoaded: () => privileged },
      pluginActiveInProject: (_id, project) => project === "/allowed",
    });
    const deniedProject = await scopedReg.resolveSessionExpert(
      { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "2.0.0" },
      "/other",
    );
    expect(deniedProject.ok).toBe(false);
    if (!deniedProject.ok) expect(deniedProject.status.reason).toBe("plugin_disabled");

    const skippedAvatar = await scopedReg.resolveSessionExpert(
      { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "2.0.0" },
      "/allowed",
      { skipAvatar: true },
    );
    expect(skippedAvatar.ok).toBe(true);
    if (skippedAvatar.ok) expect(skippedAvatar.resolved.resolution.avatarUrl).toBeUndefined();
  });

  it("serializes activate/deactivate per session, tracks activeTurnIds, arms immediate idle release, and evicts cleanly", async () => {
    vi.useFakeTimers();
    try {
      const dir = makePluginDir();
      const loaded = fakeLoadedPlugin(dir);
      const registry = createExpertRegistry({
        plugins: { listLoaded: () => [loaded], getLoaded: () => loaded },
        pluginActiveInProject: () => true,
      });
      const events: string[] = [];
      const evictedSessions: string[] = [];
      let releaseDeactivate!: () => void;
      const instances = createExpertInstanceManager({
        idleTimeoutMs: 200,
        onSessionEvicted: (sid) => evictedSessions.push(sid),
        callPluginExpert: async (_pluginId, method) => {
          events.push(`start:${method}`);
          if (method === "expert.deactivate") {
            await new Promise<void>((resolve) => {
              releaseDeactivate = resolve;
            });
          }
          events.push(`end:${method}`);
          return { ok: true };
        },
      });
      const resolved = await registry.resolveSessionExpert({
        pluginId: "acme.rust",
        expertId: "rust-reviewer",
        boundVersion: "2.0.0",
      });
      if (!resolved.ok) throw new Error("expected ok");

      await instances.activateForSession("s-idle", resolved.resolved, (g) =>
        registry.assembleExpertResources(resolved.resolved, g, true),
      );
      expect(instances.getActive("s-idle")).toBeDefined();

      instances.markTurnStarted("s-idle", "t1");
      instances.markTurnStarted("s-idle", "t2");
      instances.markTurnEnded("s-idle", "t1");
      await vi.advanceTimersByTimeAsync(300);
      expect(instances.getActive("s-idle")).toBeDefined();

      const deact = instances.deactivateSession("s-idle");
      const react = instances.activateForSession("s-idle", resolved.resolved, (g) =>
        registry.assembleExpertResources(resolved.resolved, g, true),
      );
      await vi.waitFor(() => expect(releaseDeactivate).toBeTypeOf("function"));
      releaseDeactivate();
      await Promise.all([deact, react]);
      expect(instances.getActive("s-idle")).toBeDefined();
      expect(events).toEqual([
        "start:expert.activate",
        "end:expert.activate",
        "start:expert.deactivate",
        "end:expert.deactivate",
        "start:expert.activate",
        "end:expert.activate",
      ]);

      await instances.evictPlugin("acme.rust");
      expect(instances.getActive("s-idle")).toBeUndefined();
      expect(evictedSessions).toEqual(["s-idle"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces strict beforeTurnFinish decision schema (S-H2) and private tool M1/M2/Plan guards", async () => {
    const dir = makePluginDir();
    const loaded = fakeLoadedPlugin(dir);
    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [loaded], getLoaded: () => loaded },
      pluginActiveInProject: () => true,
    });
    let nextCheckReturn: unknown = { action: "accept" };
    const instances = createExpertInstanceManager({
      callPluginExpert: async (_pluginId, method, payload) => {
        if (method === "expert.beforeTurnFinish") return nextCheckReturn;
        if (method === "expert.executeTool") return { ok: true, args: payload.args };
        return { ok: true };
      },
    });
    const resolved = await registry.resolveSessionExpert({
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "2.0.0",
    });
    if (!resolved.ok) throw new Error("expected ok");
    const inst = await instances.activateForSession("s-sec", resolved.resolved, (g) =>
      registry.assembleExpertResources(resolved.resolved, g, true),
    );
    const wireName = expertPrivateToolWireName("acme.rust", "rust-reviewer", "lint_check");
    const binding = inst.resources.privateTools.find((t) => t.fullName === wireName)!.ptcBinding!;

    const bare = await instances.executePrivateTool({ sessionId: "s-sec", toolName: "lint_check", args: {} });
    expect(bare.ok).toBe(false);
    expect(bare.errorCode).toBe("TOOL_NOT_FOUND");

    const missingBinding = await instances.executePrivateTool({ sessionId: "s-sec", toolName: wireName, args: {}, bound: true });
    expect(missingBinding.ok).toBe(false);
    expect(missingBinding.errorCode).toBe("TOOL_NOT_FOUND");

    const protoRole = await instances.executePrivateTool({ sessionId: "s-sec", toolName: wireName, args: {}, role: "constructor" });
    expect(protoRole.ok).toBe(false);
    expect(protoRole.errorCode).toBe("PERMISSION_DENIED");

    const planOk = await instances.executePrivateTool({
      sessionId: "s-sec",
      toolName: wireName,
      args: { action: "inspect" },
      mode: "plan",
      ptcBinding: binding,
      bound: true,
    });
    expect(planOk.ok).toBe(true);
    const planDenied = await instances.executePrivateTool({
      sessionId: "s-sec",
      toolName: wireName,
      args: { action: "mutate" },
      mode: "plan",
    });
    expect(planDenied.ok).toBe(false);
    expect(planDenied.errorCode).toBe("PLUGIN_DISABLED_IN_PLAN");

    const ctx = {
      sessionId: "s-sec",
      turnId: "t-1",
      surface: "delivery" as const,
      checkId: "verify-tests",
      revisionCount: 0,
      history: [],
      candidate: {},
      usage: { inputTokens: 0, outputTokens: 0, elapsedMs: 0 },
    };
    const badDecisions: unknown[] = [
      { action: "unknown" },
      { action: "revise", message: "   " },
      { action: "revise", message: "x".repeat(9000) },
      { action: "blocked", reason: "" },
      { action: "requestConfirmation", confirmation: { title: "Hi", summary: "Body", actions: [] } },
      {
        action: "requestConfirmation",
        confirmation: {
          title: "Hi",
          summary: "Body",
          previewFilePath: "../escape.md",
          actions: [{ id: "ok", label: "OK" }],
        },
      },
      {
        action: "requestConfirmation",
        confirmation: {
          title: "Hi",
          summary: "Body",
          actions: [
            { id: "dup", label: "A" },
            { id: "dup", label: "B" },
          ],
        },
      },
    ];
    for (const bad of badDecisions) {
      nextCheckReturn = bad;
      await expect(instances.runBeforeTurnFinish(ctx)).rejects.toMatchObject({
        errorCode: "EXPERT_CHECK_FAILED",
      });
    }
    nextCheckReturn = {
      action: "requestConfirmation",
      confirmation: {
        title: "Proceed?",
        summary: "Review changes",
        previewFilePath: "docs/plan.md",
        actions: [{ id: "ok", label: "Approve", variant: "primary" }],
      },
    };
    const good = await instances.runBeforeTurnFinish(ctx);
    expect(good.action).toBe("requestConfirmation");
  });

  it("hardens plugin-expert-host (Object.hasOwn, dataDir refusal) and handleStateBrokerCall (spoofing & 10 MiB cap)", async () => {
    const { handleExpertParentCall, clearLoadedExpertModules } = await import("./plugin-expert-host.mjs");
    clearLoadedExpertModules();
    const dir = makePluginDir();
    const workspace = mkdtempSync(join(tmpdir(), "pi-expert-ws-"));
    const dataDir = join(workspace, "app-data");
    tempDirs.push(workspace);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(workspace, "hello.txt"), "hello world");
    writeFileSync(join(dataDir, "secret.db"), "top-secret");
    writeFileSync(
      join(dir, "expert-sec.mjs"),
      `export default {
        tools: { read_ws: async (args, ctx) => ctx.readWorkspaceFile(args.path) },
        checks: {},
      };`,
    );

    await expect(
      handleExpertParentCall({
        method: "expert.executeTool",
        payload: { sessionId: "s1", pluginId: "acme.rust", expertId: "rust-reviewer", version: "2.0.0", entry: "expert-sec.mjs", toolName: "toString", args: {} },
        pluginPath: dir,
        pluginModule: {},
        callBroker: async () => null,
      }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });

    const okRead = await handleExpertParentCall({
      method: "expert.executeTool",
      payload: { sessionId: "s1", pluginId: "acme.rust", expertId: "rust-reviewer", version: "2.0.0", entry: "expert-sec.mjs", workspacePath: workspace, dataDir, toolName: "read_ws", args: { path: "hello.txt" } },
      pluginPath: dir,
      pluginModule: {},
      callBroker: async () => null,
    });
    expect(okRead).toBe("hello world");

    await expect(
      handleExpertParentCall({
        method: "expert.executeTool",
        payload: { sessionId: "s1", pluginId: "acme.rust", expertId: "rust-reviewer", version: "2.0.0", entry: "expert-sec.mjs", workspacePath: workspace, dataDir, toolName: "read_ws", args: { path: "app-data/secret.db" } },
        pluginPath: dir,
        pluginModule: {},
        callBroker: async () => null,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    const loaded = fakeLoadedPlugin(dir);
    const hostCalls: string[] = [];
    let stateBrokerResult: unknown;
    let spoofError: unknown;
    let oversizeError: unknown;
    const svc = createExpertServices({
      plugins: {
        listLoaded: () => [loaded],
        getLoaded: (id: string) => (id === "acme.rust" ? loaded : undefined),
        getPluginSettings: async () => [],
        callExpertMethod: async (_pluginId: string, method: string, payload: Record<string, unknown>) => {
          if (method === "expert.activate") {
            const token = String(payload.stateToken ?? "");
            stateBrokerResult = await svc.handleStateBrokerCall("acme.rust", "experts.state.set", ["s-real", "k", { a: 1 }, token]);
            try {
              await svc.handleStateBrokerCall("acme.rust", "experts.state.get", ["s-other", "k", token]);
            } catch (e) {
              spoofError = e;
            }
            try {
              await svc.handleStateBrokerCall("acme.rust", "experts.state.writeFile", ["s-real", "big.txt", "x".repeat(10 * 1024 * 1024 + 1), token]);
            } catch (e) {
              oversizeError = e;
            }
          }
          return { ok: true };
        },
      } as any,
      getHost: () =>
        ({
          call: async (method: string) => {
            hostCalls.push(method);
            return { ok: true };
          },
        }) as any,
      pluginActiveInProject: () => true,
      emitAgentEvent: () => {},
      logger: { app: () => {} } as any,
      dataDir,
    });
    const res = await svc.registry.resolveSessionExpert({ pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "2.0.0" });
    if (!res.ok) throw new Error("expected ok");
    await svc.instances.activateForSession("s-real", res.resolved, (g) => svc.registry.assembleExpertResources(res.resolved, g, true));
    expect(stateBrokerResult).toEqual({ ok: true });
    expect(spoofError).toMatchObject({ code: "PERMISSION_DENIED" });
    expect(oversizeError).toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(hostCalls).toEqual(["experts.state.set"]);
    await svc.dispose();
  });

  it("sets confirmation pending sentinel before DB create, resolves with DB-validated fields, and scopes cancel by confirmationId", async () => {
    let releaseCreate!: () => void;
    const broker = createExpertConfirmationBroker({
      getHost: () =>
        ({
          call: async (method: string, params: any) => {
            if (method === "experts.confirmations.create") {
              await new Promise<void>((resolve) => {
                releaseCreate = resolve;
              });
              return {
                confirmation: {
                  confirmationId: "c-slow",
                  ...params,
                  status: "pending",
                  createdAt: new Date().toISOString(),
                },
              };
            }
            if (method === "experts.confirmations.resolve") {
              return {
                confirmation: {
                  confirmationId: params.confirmationId,
                  sessionId: params.sessionId,
                  turnId: "t-1",
                  status: "resolved",
                  selectedActionId: "db-validated-action",
                  note: "db-validated-note",
                },
              };
            }
            return { cancelled: 1 };
          },
        }) as any,
      emitAgentEvent: () => {},
    });

    const creatingPromise = broker.requestConfirmation({
      sessionId: "s-race",
      turnId: "t-1",
      checkId: "chk",
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      expertLabel: "Rust",
      expertVersion: "2.0.0",
      title: "Confirm",
      summary: "Summary",
      actions: [{ id: "ok", label: "OK" }],
    });
    expect(broker.hasPendingConfirmation("s-race")).toBe(true);
    await broker.cancelForSession("s-race");
    releaseCreate();
    expect(await creatingPromise).toEqual({ status: "cancelled", confirmationId: "c-slow" });
    expect(broker.hasPendingConfirmation("s-race")).toBe(false);

    const req2 = broker.requestConfirmation({
      sessionId: "s-db",
      turnId: "t-2",
      checkId: "chk",
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      expertLabel: "Rust",
      expertVersion: "2.0.0",
      title: "Confirm 2",
      summary: "Summary 2",
      actions: [{ id: "db-validated-action", label: "OK" }],
    });
    releaseCreate();
    await vi.waitFor(() => expect(broker.hasPendingConfirmation("s-db")).toBe(true));
    await broker.cancelForSession("s-db", "c-different");
    expect(broker.hasPendingConfirmation("s-db")).toBe(true);

    await broker.resolveConfirmation({
      confirmationId: "c-slow",
      sessionId: "s-db",
      actionId: "raw-caller-action",
      note: "raw-caller-note",
    });
    expect(await req2).toEqual({
      status: "resolved",
      confirmationId: "c-slow",
      actionId: "db-validated-action",
      note: "db-validated-note",
    });
  });

  it("validates sessionCreate expert bindings and supports orthogonal Goal task mode runs in Agent & PTC (P0-5)", async () => {
    const dir = makePluginDir();
    const loaded = fakeLoadedPlugin(dir);
    (loaded.manifest.contributes as any).experts[0].versions["2.0.0"].baseModes = { allowed: ["ptc"] };
    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [loaded], getLoaded: () => loaded },
      pluginActiveInProject: () => true,
    });

    expect(() =>
      validateSessionCreateExpert({
        expert: { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "1.0.0" },
        projectPath: dir,
        mode: "ptc",
        registry,
      }),
    ).toThrow(/latest Expert version/);
    expect(() =>
      validateSessionCreateExpert({
        expert: { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "2.0.0" },
        projectPath: dir,
        mode: "agent",
        registry,
      }),
    ).toThrow(/does not allow base mode/);
    expect(() =>
      validateSessionCreateExpert({
        expert: { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "2.0.0" },
        projectPath: dir,
        mode: "ptc",
        registry,
      }),
    ).not.toThrow();

    const { createModeRunCoordinator } = await import("../runtime/mode-runs");
    const calls: Array<{ method: string; params: any }> = [];
    let openRun: any = null;
    const goalDef = {
      version: 1,
      id: "goal",
      label: "Goal",
      description: "",
      permission: "agent",
      prompt: "",
      source: "builtin",
      artifacts: [],
      budget: { maxTurns: 256, maxTokens: null },
      returnTo: "agent",
      stages: [{ id: "work", prompt: "", permission: "agent", loop: true, onEnter: [], onCompaction: [], exit: [] }],
    };
    const runs = createModeRunCoordinator({
      getHost: () =>
        ({
          call: async (method: string, params: any) => {
            calls.push({ method, params });
            if (method === "modes.get") return { run: openRun };
            if (method === "modes.startGoal") {
              openRun = {
                id: "run-goal-1",
                sessionId: params.sessionId,
                modeId: "goal",
                snapshotHash: "h",
                input: params.input,
                stageId: "work",
                state: "running",
                revision: 1,
                roundsCompleted: 0,
                tokensUsed: 0,
                artifactPaths: {},
                createdAt: "t",
                updatedAt: "t",
              };
              return { claimed: true, run: openRun, enteredStage: true, definition: params.modeSnapshot };
            }
            if (method === "modes.claimTurn") {
              return { claimed: true, run: openRun, enteredStage: false, definition: goalDef };
            }
            return { ok: true };
          },
        }) as any,
      catalog: { definition: async (id: string) => (id === "goal" ? goalDef : undefined) } as any,
      startContinuation: async () => {},
      abortTurn: async () => {},
      notifyTurn: async () => {},
      logger: { app: () => {} },
      isQuitting: () => false,
    });

    const first = await runs.prepareTurn({
      sessionId: "s-goal-ptc",
      turnId: "t-1",
      sessionMode: "ptc",
      content: "Ship feature X",
      origin: "user",
      startGoal: false,
      activeGoalTask: true,
    });
    expect(first?.definition.id).toBe("goal");
    expect(first?.modeTurn?.runId).toBe("run-goal-1");
    expect(calls.some((c) => c.method === "modes.startGoal")).toBe(true);
    const goalStart = calls.find((c) => c.method === "modes.startGoal");
    expect(goalStart?.params.bindExistingGoal).toBe(true);

    const cont = await runs.prepareTurn({
      sessionId: "s-goal-ptc",
      turnId: "t-2",
      sessionMode: "ptc",
      content: "continue",
      origin: "host",
      activeGoalTask: true,
    });
    expect(cont?.definition.id).toBe("goal");
    expect(cont?.modeTurn?.runId).toBe("run-goal-1");
    expect(calls.at(-1)?.method).toBe("modes.claimTurn");
  });
});
