import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createExpertConfirmationBroker,
  createExpertInstanceManager,
  createExpertRegistry,
  expertPrivateToolWireName,
  prepareExpertForTurnLaunch,
} from "./index";
import { loadSafeExpertAvatarDataUrl } from "./expert-registry";
import type { LoadedPlugin } from "../plugin-runtime";

const tempDirs: string[] = [];
function makePluginDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-expert-test-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "skills"), { recursive: true });
  writeFileSync(join(dir, "prompt.md"), "You are a strict Rust reviewer.");
  writeFileSync(join(dir, "skills", "audit.md"), "---\nname: Rust Audit\ndescription: Checks unsafe blocks\n---\n# Rust Audit\nCheck unsafe.");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeLoadedPlugin(
  dir: string,
  overrides?: {
    versions?: Record<string, any>;
    latest?: string;
    expertId?: string;
    permissions?: Set<string>;
    netDomains?: string[];
  },
): LoadedPlugin {
  const expertId = overrides?.expertId ?? "rust-reviewer";
  const latest = overrides?.latest ?? "2.0.0";
  const versions = overrides?.versions ?? {
    "1.0.0": {
      entry: "expert-v1.mjs",
      prompt: "Legacy v1 prompt",
      privateTools: [{ name: "lint_check", description: "Run v1 lint" }],
      roles: { main: { tools: ["lint_check"] } },
    },
    "2.0.0": {
      entry: "expert-v2.mjs",
      promptFile: "prompt.md",
      baseModes: { allowed: ["agent", "ptc"], preferred: "ptc" },
      skills: ["skills/audit.md"],
      privateTools: [
        { name: "lint_check", description: "Run v2 lint", planSafeActions: ["inspect"] },
        { name: "secret_audit", description: "Deep audit" },
      ],
      subagents: {
        inheritGlobal: false,
        local: [
          {
            name: "auditor",
            description: "Audits unsafe Rust code",
            prompt: "Audit carefully",
            tools: ["secret_audit"],
            skills: ["skills/audit.md"],
          },
        ],
      },
      roles: {
        main: { tools: ["lint_check"], skills: ["skills/audit.md"] },
        auditor: { tools: ["secret_audit"], skills: ["skills/audit.md"] },
      },
      checks: [{ id: "verify-tests", appliesTo: ["delivery", "planDraft"], required: true }],
    },
  };
  return {
    manifest: {
      id: "acme.rust",
      name: "Acme Rust",
      version: "2.0.0",
      main: "index.mjs",
      schemaVersion: 1,
      ...(overrides?.netDomains ? { net: { domains: overrides.netDomains } } : {}),
      contributes: {
        experts: [
          {
            id: expertId,
            label: "Rust Reviewer",
            description: "Strict Rust expert",
            latest,
            versions,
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

describe("Session Expert Registry & Multi-Version Resolution (D2, D7, D9)", () => {
  it("lists only latest versions for new sessions and hides experts on remote workspaces", () => {
    const dir = makePluginDir();
    const plugin = fakeLoadedPlugin(dir);
    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [plugin], getLoaded: (id) => (id === plugin.manifest.id ? plugin : undefined) },
      pluginActiveInProject: () => true,
    });

    const list = registry.listLatestExperts("/local/repo");
    expect(list).toHaveLength(1);
    expect(list[0].latestVersion).toBe("2.0.0");
    expect(list[0].versions).toEqual(["1.0.0", "2.0.0"]);

    expect(registry.listLatestExperts("remote-project:host-1:/repo")).toEqual([]);
  });

  it("refreshes draft and bound display text without translating the runtime identity", async () => {
    const plugin = fakeLoadedPlugin(makePluginDir());
    plugin.manifest.i18n = { en: { name: "Rust Tools" }, "zh-CN": { name: "Rust 工具" } };
    const expert = plugin.manifest.contributes!.experts![0];
    expert.i18n = {
      en: { label: "Rust Review", description: "Check Rust code" },
      "zh-CN": { label: "Rust 审查", description: "  " },
    };
    let locale = "en";
    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [plugin], getLoaded: () => plugin },
      pluginActiveInProject: () => true,
      getLocale: () => locale,
    });
    const binding = { pluginId: plugin.manifest.id, expertId: expert.id, boundVersion: "1.0.0" };
    const english = { pluginName: "Rust Tools", label: "Rust Review", description: "Check Rust code" };
    expect(registry.listLatestExperts()[0]).toMatchObject(english);
    locale = "zh-Hans";
    const chinese = { pluginName: "Rust 工具", label: "Rust 审查", description: "Strict Rust expert" };
    expect(registry.listLatestExperts()[0]).toMatchObject(chinese);
    const bound = await registry.resolveSessionExpert(binding);
    if (!bound.ok) throw new Error("Expected a bound expert");
    expect(bound.resolved.resolution).toMatchObject({ ...chinese, status: "exact", version: "1.0.0" });
    expect(bound.resolved.contrib.label).toBe("Rust Reviewer");
    expect(await registry.assembleExpertResources(bound.resolved, "generation")).toMatchObject({
      label: "Rust Reviewer", systemPrompt: "Legacy v1 prompt", version: "1.0.0",
    });
    locale = "zh-TW";
    expect(await registry.resolveSessionExpert({ ...binding, boundVersion: "1.5.0" })).toMatchObject({
      resolved: { resolution: { ...english, status: "upgraded", version: "2.0.0" } },
    });
    delete expert.i18n.en;
    expect(registry.listLatestExperts()[0]).toMatchObject({ label: "Rust Reviewer", description: "Strict Rust expert" });
  });

  it("loads safe plugin avatar images into data URIs and rejects unsafe or oversized assets", async () => {
    const dir = makePluginDir();
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(
      join(dir, "assets", "badge.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#4f46e5"/></svg>',
    );
    writeFileSync(
      join(dir, "assets", "unsafe.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    writeFileSync(join(dir, "assets", "huge.png"), Buffer.alloc(260 * 1024, 1));

    const okUrl = loadSafeExpertAvatarDataUrl(dir, "assets/badge.svg");
    expect(okUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(loadSafeExpertAvatarDataUrl(dir, "assets/unsafe.svg")).toBeUndefined();
    expect(loadSafeExpertAvatarDataUrl(dir, "assets/huge.png")).toBeUndefined();
    expect(loadSafeExpertAvatarDataUrl(dir, "../escape.png")).toBeUndefined();
    expect(loadSafeExpertAvatarDataUrl(dir, "https://example.com/x.png")).toBeUndefined();

    const plugin = fakeLoadedPlugin(dir);
    (plugin.manifest.contributes as any).experts[0].avatar = "assets/badge.svg";
    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [plugin], getLoaded: () => plugin },
      pluginActiveInProject: () => true,
    });
    const list = registry.listLatestExperts("/local/repo");
    expect(list[0].avatarUrl).toBe(okUrl);

    const res = await registry.resolveSessionExpert({
      pluginId: plugin.manifest.id,
      expertId: "rust-reviewer",
      boundVersion: "2.0.0",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.resolved.resolution.avatarUrl).toBe(okUrl);
      expect(res.resolved.resolution.pluginName).toBe("Acme Rust");
      expect(res.resolved.resolution.description).toBe("Strict Rust expert");
    }
  });

  it("resolves exact historical version, smooth auto-upgrade, and unavailable states", async () => {
    const dir = makePluginDir();
    let plugin: LoadedPlugin | undefined = fakeLoadedPlugin(dir);
    let disabled = false;
    const registry = createExpertRegistry({
      plugins: {
        listLoaded: () => (plugin ? [plugin] : []),
        getLoaded: (id) => (plugin && id === plugin.manifest.id ? plugin : undefined),
      },
      pluginActiveInProject: () => true,
      isPluginInstalledDisabled: async () => disabled,
    });

    // 1. Breaking upgrade retained v1.0.0 -> historical session keeps v1.0.0
    const exact = await registry.resolveSessionExpert({
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "1.0.0",
    });
    expect(exact.ok).toBe(true);
    if (exact.ok) expect(exact.resolved.resolution).toMatchObject({ status: "exact", version: "1.0.0" });

    // 2. Smooth upgrade (v1.5.0 not retained) -> auto-upgrades to latest 2.0.0
    const upgraded = await registry.resolveSessionExpert({
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "1.5.0",
    });
    expect(upgraded.ok).toBe(true);
    if (upgraded.ok) {
      expect(upgraded.resolved.resolution).toMatchObject({
        status: "upgraded",
        fromVersion: "1.5.0",
        version: "2.0.0",
      });
    }

    // 3. Disabled plugin -> unavailable (plugin_disabled)
    plugin = undefined;
    disabled = true;
    const disabledRes = await registry.resolveSessionExpert({
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "2.0.0",
    });
    expect(disabledRes.ok).toBe(false);
    if (!disabledRes.ok) expect(disabledRes.status.reason).toBe("plugin_disabled");

    // 4. Uninstalled plugin -> unavailable (plugin_uninstalled)
    disabled = false;
    const uninstalledRes = await registry.resolveSessionExpert({
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "2.0.0",
    });
    expect(uninstalledRes.ok).toBe(false);
    if (!uninstalledRes.ok) expect(uninstalledRes.status.reason).toBe("plugin_uninstalled");
  });
});

describe("Expert Instance Manager, Role Grants, PTC Binding & Lazy Upgrade (D2, D7, D8)", () => {
  it("lazily updates boundVersion on turn launch, enforces role isolation & PTC binding, and releases on idle", async () => {
    vi.useFakeTimers();
    try {
      const dir = makePluginDir();
      const plugin = fakeLoadedPlugin(dir);
      const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
      const hostCalls: Array<{ method: string; params: unknown }> = [];

      const registry = createExpertRegistry({
        plugins: { listLoaded: () => [plugin], getLoaded: (id) => (id === plugin.manifest.id ? plugin : undefined) },
        pluginActiveInProject: () => true,
      });
      const instances = createExpertInstanceManager({
        idleTimeoutMs: 500,
        callPluginExpert: async (_pluginId, method, payload) => {
          calls.push({ method, payload });
          if (method === "expert.executeTool") return { ok: true, tool: payload.toolName };
          return { ok: true };
        },
      });

      const payload = await prepareExpertForTurnLaunch({
        sessionId: "s-1",
        binding: { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "1.5.0" },
        baseMode: "ptc",
        workspacePath: dir,
        host: {
          call: async (method: string, params?: unknown) => {
            hostCalls.push({ method, params });
            return { updated: true } as any;
          },
        } as any,
        registry,
        instances,
      });

      // Lazy DB update triggered only on actual launch for upgraded version
      expect(hostCalls).toEqual([
        {
          method: "experts.updateBoundVersion",
          params: { sessionId: "s-1", pluginId: "acme.rust", expertId: "rust-reviewer", version: "2.0.0" },
        },
      ]);
      expect(payload.version).toBe("2.0.0");
      expect(payload.mainPrivateTools.map((t) => t.name)).toEqual(["lint_check"]);
      expect(payload.roleGrants.auditor.tools.map((t) => t.name)).toEqual(["secret_audit"]);
      expect(payload.inheritGlobalSubagents).toBe(false);

      const lintWire = expertPrivateToolWireName("acme.rust", "rust-reviewer", "lint_check");
      const auditWire = expertPrivateToolWireName("acme.rust", "rust-reviewer", "secret_audit");
      expect(lintWire).toBe("expert_acme_rust_rust_reviewer_lint_check");
      expect(/^[A-Za-z_][A-Za-z0-9_]*$/.test(lintWire)).toBe(true);
      const mainPtcBinding = payload.mainPrivateTools[0].ptcBinding!;

      // Main role can call lint_check with valid PTC binding
      const okMain = await instances.executePrivateTool({
        sessionId: "s-1",
        toolName: lintWire,
        args: {},
        role: "main",
        ptcBinding: mainPtcBinding,
      });
      expect(okMain.ok).toBe(true);

      // Stale PTC binding is refused
      const badBinding = await instances.executePrivateTool({
        sessionId: "s-1",
        toolName: lintWire,
        args: {},
        role: "main",
        ptcBinding: "expert:acme.rust:rust-reviewer:2.0.0:stale-gen:lint_check",
      });
      expect(badBinding.ok).toBe(false);
      expect(badBinding.errorCode).toBe("TOOL_NOT_FOUND");

      // Main role CANNOT call auditor-only secret_audit (strict per-role isolation)
      const deniedMain = await instances.executePrivateTool({
        sessionId: "s-1",
        toolName: auditWire,
        args: {},
        role: "main",
      });
      expect(deniedMain.ok).toBe(false);
      expect(deniedMain.errorCode).toBe("PERMISSION_DENIED");

      // Auditor subagent role CAN call secret_audit, CANNOT call lint_check
      const okAuditor = await instances.executePrivateTool({
        sessionId: "s-1",
        toolName: auditWire,
        args: {},
        role: "auditor",
      });
      expect(okAuditor.ok).toBe(true);
      const deniedAuditor = await instances.executePrivateTool({
        sessionId: "s-1",
        toolName: lintWire,
        args: {},
        role: "auditor",
      });
      expect(deniedAuditor.ok).toBe(false);
      expect(deniedAuditor.errorCode).toBe("PERMISSION_DENIED");

      // Idle release after turn ends
      instances.markTurnStarted("s-1");
      instances.markTurnEnded("s-1");
      expect(instances.getActive("s-1")).toBeDefined();
      await vi.advanceTimersByTimeAsync(600);
      expect(instances.getActive("s-1")).toBeUndefined();
      expect(calls.some((c) => c.method === "expert.deactivate")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers session ownership BEFORE onActivate and detaches synchronously BEFORE onDeactivate", async () => {
    const dir = makePluginDir();
    const loaded = fakeLoadedPlugin(dir);
    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [loaded], getLoaded: (id: string) => (id === "acme.rust" ? loaded : undefined) } as any,
      pluginActiveInProject: () => true,
    });
    let ownerDuringActivate: string | undefined;
    let ownerDuringDeactivate: string | undefined;
    let tokenValidDuringActivate = false;
    let tokenValidDuringDeactivate = false;
    let capturedToken = "";
    const instances = createExpertInstanceManager({
      callPluginExpert: async (_pluginId, method, payload) => {
        const token = String(payload.stateToken ?? "");
        if (method === "expert.activate") {
          ownerDuringActivate = instances.getActive("s-own")?.pluginId;
          tokenValidDuringActivate = instances.verifyStateInvocation("acme.rust", token, "s-own") === "s-own";
          capturedToken = token;
        }
        if (method === "expert.deactivate") {
          ownerDuringDeactivate = instances.getActive("s-own")?.pluginId;
          tokenValidDuringDeactivate = instances.verifyStateInvocation("acme.rust", token, "s-own") === "s-own";
        }
        return { ok: true };
      },
    });
    const resolved = await registry.resolveSessionExpert({
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "2.0.0",
    });
    if (!resolved.ok) throw new Error("expected ok");
    await instances.activateForSession("s-own", resolved.resolved, (gen) =>
      registry.assembleExpertResources(resolved.resolved, gen, true),
    );
    expect(ownerDuringActivate).toBe("acme.rust");
    expect(tokenValidDuringActivate).toBe(true);
    // Once activate finishes, the invocation token is immediately revoked.
    expect(instances.verifyStateInvocation("acme.rust", capturedToken, "s-own")).toBeNull();
    await instances.deactivateSession("s-own");
    // Detached synchronously BEFORE awaiting onDeactivate (eliminates race with concurrent activation)
    expect(ownerDuringDeactivate).toBeUndefined();
    // Yet stateToken remains authorized during onDeactivate so cleanup state writes succeed
    expect(tokenValidDuringDeactivate).toBe(true);
    expect(instances.getActive("s-own")).toBeUndefined();
  });
});

describe("Expert Confirmation Broker (D6)", () => {
  it("tracks pending confirmation, blocks steer, and resolves cleanly", async () => {
    const events: unknown[] = [];
    const broker = createExpertConfirmationBroker({
      getHost: () =>
        ({
          call: async (method: string, params: any) => {
            if (method === "experts.confirmations.create") {
              return {
                confirmation: {
                  confirmationId: "c-1",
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
                  selectedActionId: params.actionId,
                  note: params.note,
                },
              };
            }
            return { cancelled: 1 };
          },
        }) as any,
      emitAgentEvent: (env) => events.push(env),
    });

    const waitPromise = broker.requestConfirmation({
      sessionId: "s-1",
      turnId: "t-1",
      checkId: "perf",
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      expertLabel: "Rust Reviewer",
      expertVersion: "2.0.0",
      title: "Latency slightly above target",
      summary: "Measured 230ms vs 200ms target.",
      actions: [
        { id: "accept", label: "Accept result", variant: "primary" },
        { id: "revise", label: "Continue optimizing", allowNote: true },
      ],
    });

    await vi.waitFor(() => expect(broker.hasPendingConfirmation("s-1")).toBe(true));

    await broker.resolveConfirmation({
      confirmationId: "c-1",
      sessionId: "s-1",
      actionId: "revise",
      note: "Try zero-copy parsing",
    });

    const reply = await waitPromise;
    expect(reply).toEqual({
      status: "resolved",
      confirmationId: "c-1",
      actionId: "revise",
      note: "Try zero-copy parsing",
    });
    expect(broker.hasPendingConfirmation("s-1")).toBe(false);
    expect(events).toHaveLength(2);
    expect((events[0] as any).event.request.confirmationId).toBe("c-1");
    expect((events[1] as any).event.actionId).toBe("revise");
  });

  it("cancels pending confirmation immediately on AbortSignal", async () => {
    const events: unknown[] = [];
    const broker = createExpertConfirmationBroker({
      getHost: () =>
        ({
          call: async (method: string, params: any) => {
            if (method === "experts.confirmations.create") {
              return {
                confirmation: {
                  confirmationId: "c-abort",
                  ...params,
                  status: "pending",
                  createdAt: new Date().toISOString(),
                },
              };
            }
            return { cancelled: 1 };
          },
        }) as any,
      emitAgentEvent: (env) => events.push(env),
    });

    const controller = new AbortController();
    const waitPromise = broker.requestConfirmation({
      sessionId: "s-abort",
      turnId: "t-abort",
      checkId: "loop",
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      expertLabel: "Rust Reviewer",
      expertVersion: "2.0.0",
      kind: "revision_loop_guard",
      title: "Possible revision loop",
      summary: "256 revisions reached",
      actions: [{ id: "continue", label: "Continue" }],
      signal: controller.signal,
    });

    await vi.waitFor(() => expect(broker.hasPendingConfirmation("s-abort")).toBe(true));
    controller.abort();

    const reply = await waitPromise;
    expect(reply).toEqual({ status: "cancelled", confirmationId: "c-abort" });
    expect(broker.hasPendingConfirmation("s-abort")).toBe(false);
  });
});

describe("Mode Catalog Retirement (D4)", () => {
  it("ignores ~/.pi/modes/ directories and rejects bundle writes with MODES_RETIRED", async () => {
    const { createModeCatalogService } = await import("../runtime/mode-catalog");
    const customModesDir = mkdtempSync(join(tmpdir(), "pi-retired-modes-"));
    tempDirs.push(customModesDir);
    mkdirSync(join(customModesDir, "custom-legacy"), { recursive: true });
    writeFileSync(
      join(customModesDir, "custom-legacy", "mode.md"),
      "---\nname: custom-legacy\n---\nLegacy mode",
    );

    const catalog = createModeCatalogService({ dir: customModesDir });
    const loaded = await catalog.catalog();
    expect(loaded.modes.some((m) => m.id === "custom-legacy")).toBe(false);
    expect(loaded.modes.some((m) => m.id === "agent")).toBe(true);
    expect(loaded.modes.some((m) => m.id === "ptc")).toBe(true);

    await expect(catalog.write("custom-legacy", "test")).rejects.toMatchObject({
      errorCode: "MODES_RETIRED",
    });
    await expect(catalog.remove("custom-legacy")).rejects.toMatchObject({
      errorCode: "MODES_RETIRED",
    });
  });
});

describe("Plugin Expert Worker Host (D3, D6)", () => {
  it("loads an Expert entry module, proxies ctx.state, runs private tools and beforeTurnFinish", async () => {
    const { handleExpertParentCall, clearLoadedExpertModules } = await import("./plugin-expert-host.mjs");
    clearLoadedExpertModules();
    const dir = makePluginDir();
    writeFileSync(
      join(dir, "expert-v2.mjs"),
      `export default {
        async onActivate(ctx) {
          await ctx.state.set("activated", true);
        },
        tools: {
          lint_check: async (args, ctx) => {
            const wasActive = await ctx.state.get("activated");
            return { ok: true, wasActive, target: args.target };
          },
        },
        checks: {
          "verify-tests": async (input, ctx) => {
            await ctx.state.writeFile("last-check.txt", input.surface);
            return { action: "accept", summary: "all green" };
          },
        },
      };`,
    );

    const kv = new Map<string, unknown>();
    const files = new Map<string, string>();
    const callBroker = async (method: string, args: unknown[]) => {
      if (method === "experts.state.set") {
        kv.set(String(args[1]), args[2]);
        return { ok: true };
      }
      if (method === "experts.state.get") {
        return kv.get(String(args[1]));
      }
      if (method === "experts.state.writeFile") {
        files.set(String(args[1]), String(args[2]));
        return { ok: true };
      }
      return {};
    };
    const basePayload = {
      sessionId: "s-worker",
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      version: "2.0.0",
      entry: "expert-v2.mjs",
    };

    await handleExpertParentCall({
      method: "expert.activate",
      payload: basePayload,
      pluginPath: dir,
      pluginModule: {},
      callBroker,
    });
    const toolRes = await handleExpertParentCall({
      method: "expert.executeTool",
      payload: { ...basePayload, toolName: "lint_check", args: { target: "src/lib.rs" } },
      pluginPath: dir,
      pluginModule: {},
      callBroker,
    });
    expect(toolRes).toEqual({ ok: true, wasActive: true, target: "src/lib.rs" });

    const checkRes = await handleExpertParentCall({
      method: "expert.beforeTurnFinish",
      payload: {
        ...basePayload,
        context: {
          sessionId: "s-worker",
          turnId: "t-1",
          surface: "delivery",
          checkId: "verify-tests",
          revisionCount: 0,
          history: [],
          candidate: {},
          usage: { inputTokens: 1, outputTokens: 1, elapsedMs: 5 },
        },
      },
      pluginPath: dir,
      pluginModule: {},
      callBroker,
    });
    expect(checkRes).toEqual({ action: "accept", summary: "all green" });
    expect(files.get("last-check.txt")).toBe("delivery");

    await handleExpertParentCall({
      method: "expert.deactivate",
      payload: basePayload,
      pluginPath: dir,
      pluginModule: {},
      callBroker,
    });
  });
});

describe("LAN WebUI v1 Expert Read-Only Gate (D9)", () => {
  it("names an Expert-bound session and leaves it writable", async () => {
    const { createLanWorkspace } = await import("@pi-desktop/host-runtime");
    const ws = createLanWorkspace({
      log: () => {},
      getHost: () =>
        ({
          call: async (method: string) => {
            if (method === "session.list") {
              return {
                sessions: [
                  {
                    id: "s-expert",
                    title: "Expert Session",
                    mode: "agent",
                    source: "desktop",
                    expert: { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "2.0.0" },
                    updatedAt: "2026-12-19T00:00:00Z",
                  },
                  {
                    id: "s-plain",
                    title: "Plain Session",
                    mode: "agent",
                    source: "desktop",
                    updatedAt: "2026-12-19T00:00:00Z",
                  },
                ],
              };
            }
            if (method === "project.list") return { projects: [] };
            if (method === "projectGroup.list") return { groups: [] };
            return {};
          },
        }) as any,
      getBridge: () => null,
      invoke: async () => ({}),
      channels: {
        sessionRename: "c2",
        projectGroupRename: "c3",
      },
      acquireSessionOperation: async () => () => {},
      configureHeldSession: async () => ({}),
      readCachedModels: async () => [],
      readThinkingTarget: async () => null,
      activeTurns: new Map(),
      organization: {
        read: () => ({ projectMeta: {}, sessionMeta: {} }) as any,
        patch: async () => ({ projectMeta: {}, sessionMeta: {} }) as any,
      },
      notifyDesktop: () => {},
    });

    const page = await ws.catalog["session/catalog"]({}, { subject: "lan:phone", roles: ["owner"] });
    const expertRow = page.items.find((s) => s.id === "s-expert");
    const plainRow = page.items.find((s) => s.id === "s-plain");
    expect(expertRow?.readOnly).toBe(false);
    expect(expertRow?.mode).toBe("expert");
    expect(plainRow?.readOnly).toBe(false);
    expect(plainRow?.mode).toBeUndefined();
  });

  it("warm-switches Agent ↔ PTC without re-activating Expert while toggling ptcBinding and cancelling in-flight checks (M4)", async () => {
    const dir = makePluginDir();
    const loaded = fakeLoadedPlugin(dir);
    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [loaded], getLoaded: (id: string) => (id === "acme.rust" ? loaded : undefined) } as any,
      pluginActiveInProject: () => true,
    });
    let observedSignal: AbortSignal | undefined;
    let activateCount = 0;
    let deactivateCount = 0;
    const instances = createExpertInstanceManager({
      callPluginExpert: async (_pluginId, method, _payload, _timeoutMs, signal) => {
        if (method === "expert.activate") activateCount += 1;
        if (method === "expert.deactivate") deactivateCount += 1;
        if (method === "expert.beforeTurnFinish") {
          observedSignal = signal;
          return await new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return { ok: true };
      },
    });
    const host = { call: async () => ({ updated: true }) } as any;

    const agentPayload = await prepareExpertForTurnLaunch({
      sessionId: "s-switch",
      binding: { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "2.0.0" },
      baseMode: "agent",
      workspacePath: dir,
      host,
      registry,
      instances,
    });
    expect(agentPayload.mainPrivateTools[0].ptcBinding).toBeUndefined();

    const ptcPayload = await prepareExpertForTurnLaunch({
      sessionId: "s-switch",
      binding: { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "2.0.0" },
      baseMode: "ptc",
      workspacePath: dir,
      host,
      registry,
      instances,
    });
    // M4: warm switch keeps the same instance generation without deactivate/re-activate
    expect(ptcPayload.generation).toBe(agentPayload.generation);
    expect(activateCount).toBe(1);
    expect(deactivateCount).toBe(0);
    expect(ptcPayload.mainPrivateTools[0].ptcBinding).toContain(ptcPayload.generation);

    const pendingCheck = instances.runBeforeTurnFinish({
      sessionId: "s-switch",
      turnId: "t-1",
      surface: "delivery",
      checkId: "verify-tests",
      revisionCount: 0,
      history: [],
      candidate: { assistantText: "hi" },
      usage: { inputTokens: 0, outputTokens: 0, elapsedMs: 0 },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(observedSignal?.aborted).toBe(false);
    instances.cancelInFlight("s-switch");
    await expect(pendingCheck).rejects.toThrow("aborted");
    expect(observedSignal?.aborted).toBe(true);
  });
});
