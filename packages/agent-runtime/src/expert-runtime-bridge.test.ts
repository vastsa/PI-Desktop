import { describe, expect, it, vi } from "vitest";
import type { AgentEventEnvelope, CommandShellOption, PlanExecution, SubagentDefinition } from "@pi-desktop/shared";
import {
  appendExpertCompactionReminder,
  assembleExpertSubagentTools,
  buildExpertRolePrivateMcpTools,
  buildExpertRolePrivateTools,
  evaluateExpertToolCommitGate,
  expertRoleSkillGuidance,
  filterNonExpertToolNames,
  runExpertDeliveryLoop,
} from "./expert-runtime-bridge.js";
import {
  ExpertFinishGate,
  type ExpertHostCaller,
  type RuntimeExpertConfig,
} from "./expert-finish-gate.js";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";

const testProvider: RuntimeProviderConfig = {
  id: "test-provider", name: "Test Provider", baseUrl: "https://catalog.invalid/v1",
  apiKey: "test-key", modelId: "test-model", apiStyle: "openai-completions",
  supportsReasoning: false, supportedThinkingLevels: ["off"],
  modelConfig: {
    source: "generic", name: "Test Model", baseUrl: "https://catalog.invalid/v1",
    reasoning: false, thinkingLevelMap: { minimal: null, xhigh: null, max: null },
    input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    contextWindow: 128_000, maxTokens: 16_000,
  },
};

const testShell: CommandShellOption = {
  id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true,
};

const sampleExpert: RuntimeExpertConfig = {
  pluginId: "acme.rust",
  expertId: "rust-reviewer",
  label: "Rust Reviewer",
  version: "2.0.0",
  generation: "gen-42",
  systemPrompt: "You are the Rust Reviewer Expert.",
  mainPrivateTools: [],
  mainPrivateMcpTools: [],
  mainSkills: [],
  inheritGlobalSubagents: false,
  localSubagents: [],
  roleGrants: {
    main: {
      tools: [
        {
          name: "lint_check",
          fullName: "expert_acme_rust_rust_reviewer_lint_check",
          description: "Run v2 lint",
          risk: "low",
          planSafeActions: ["scan"],
          schema: { type: "object", properties: { action: { type: "string" } } },
          expertPrivate: true,
          ptcBinding: "acme.rust:rust-reviewer:2.0.0:gen-42:main",
        },
        {
          name: "apply_fix",
          fullName: "expert_acme_rust_rust_reviewer_apply_fix",
          description: "Mutate workspace with fix",
          risk: "high",
          schema: { type: "object", properties: {} },
          expertPrivate: true,
        },
      ],
      skills: [
        {
          id: "expert:acme.rust/rust-reviewer/skills/audit.md",
          name: "Rust Audit",
          description: "Checks unsafe blocks",
        },
      ],
      mcp: ["bench"],
      mcpTools: [
        {
          serverId: "bench",
          toolName: "run_bench",
          fullName: "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
          description: "Run cargo bench",
          schema: { type: "object", properties: { filter: { type: "string" } } },
          ptcBinding: "expert-mcp:acme.rust:rust-reviewer:2.0.0:gen-42:bench:run_bench",
          expertPrivateMcp: true,
        },
      ],
    },
    auditor: {
      tools: [
        {
          name: "deep_audit",
          fullName: "expert_acme_rust_rust_reviewer_deep_audit",
          description: "Audit unsafe FFI",
          risk: "medium",
          planSafeActions: ["inspect"],
          schema: { type: "object", properties: { path: { type: "string" } } },
          expertPrivate: true,
          ptcBinding: "acme.rust:rust-reviewer:2.0.0:gen-42:auditor",
        },
      ],
      skills: [
        {
          id: "expert:acme.rust/rust-reviewer/skills/audit.md",
          name: "Rust Audit",
          description: "Checks unsafe blocks",
        },
      ],
      mcp: ["bench"],
      mcpTools: [
        {
          serverId: "bench",
          toolName: "run_bench",
          fullName: "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
          description: "Run cargo bench",
          schema: { type: "object", properties: { filter: { type: "string" } } },
          ptcBinding: "expert-mcp:acme.rust:rust-reviewer:2.0.0:gen-42:bench:run_bench",
          expertPrivateMcp: true,
        },
      ],
    },
  },
  checks: [
    { id: "delivery-guard", appliesTo: ["delivery"], required: true },
    { id: "plan-guard", appliesTo: ["planDraft"], required: true },
    { id: "goal-guard", appliesTo: ["goalStage"], required: true },
  ],
};

describe("Expert Runtime Bridge — tools.execute routing, role isolation & runtime integration (D6, D7)", () => {
  it("routes role-scoped private tools and private MCP tools through tools.execute with expertRole, ptcBinding, and AbortSignal", async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, content: { findings: 0 } });
    const host: ExpertHostCaller = { call };

    const auditorTools = buildExpertRolePrivateTools(sampleExpert, "auditor", "s-1", host, {
      turnId: "turn-9",
      mode: "ptc",
    });
    const auditorMcpTools = buildExpertRolePrivateMcpTools(sampleExpert, "auditor", "s-1", host, {
      turnId: "turn-9",
      mode: "ptc",
    });
    expect(auditorTools.map((t) => t.name)).toEqual([
      "expert_acme_rust_rust_reviewer_deep_audit",
    ]);
    expect(auditorMcpTools.map((t) => t.name)).toEqual([
      "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
    ]);

    // Undeclared roles AND prototype keys (Object.hasOwn guard) receive zero private tools/MCP/skills.
    for (const invalidRole of ["outsider", "toString", "constructor", "__proto__"]) {
      expect(buildExpertRolePrivateTools(sampleExpert, invalidRole, "s-1", host)).toEqual([]);
      expect(buildExpertRolePrivateMcpTools(sampleExpert, invalidRole, "s-1", host)).toEqual([]);
      expect(expertRoleSkillGuidance(sampleExpert, invalidRole)).toBeUndefined();
    }
    expect(expertRoleSkillGuidance(sampleExpert, "auditor")).toContain("Rust Audit");
    expect(expertRoleSkillGuidance(sampleExpert, "auditor")).not.toContain('role="');

    const res = await auditorTools[0].execute("tc-1", { path: "src/ffi.rs" });
    expect(call).toHaveBeenCalledWith("tools.execute", {
      sessionId: "s-1",
      turnId: "turn-9",
      toolCallId: "tc-1",
      toolName: "expert_acme_rust_rust_reviewer_deep_audit",
      args: { path: "src/ffi.rs" },
      mode: "ptc",
      declaredRisk: "medium",
      planSafeActions: ["inspect"],
      ptcBinding: "acme.rust:rust-reviewer:2.0.0:gen-42:auditor",
      expertRole: "auditor",
    });
    expect(res.content[0]).toMatchObject({ type: "text" });
    expect((res.content[0] as { text: string }).text).toContain("findings");

    // Private MCP tools also execute via tools.execute without declaredRisk/planSafeActions.
    await auditorMcpTools[0].execute("tc-mcp-1", { filter: "ffi" });
    expect(call).toHaveBeenCalledWith("tools.execute", {
      sessionId: "s-1",
      turnId: "turn-9",
      toolCallId: "tc-mcp-1",
      toolName: "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
      args: { filter: "ffi" },
      mode: "ptc",
      ptcBinding: "expert-mcp:acme.rust:rust-reviewer:2.0.0:gen-42:bench:run_bench",
      expertRole: "auditor",
    });

    // AbortSignal: pre-aborted throws immediately without hitting tools.execute.
    const preAborted = new AbortController();
    preAborted.abort();
    const callsBefore = call.mock.calls.length;
    await expect(auditorTools[0].execute("tc-pre-abort", {}, preAborted.signal)).rejects.toMatchObject({
      errorCode: "TOOL_ABORTED",
    });
    expect(call.mock.calls.length).toBe(callsBefore);

    // AbortSignal: in-flight abort sends tools.abort and rejects with TOOL_ABORTED.
    const abortCalls: Array<Record<string, unknown>> = [];
    const hangingHost: ExpertHostCaller = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "tools.abort") {
          abortCalls.push(params ?? {});
          return { ok: true, aborted: true };
        }
        return await new Promise(() => {});
      }) as any,
    };
    const hangingTools = buildExpertRolePrivateTools(sampleExpert, "auditor", "s-1", hangingHost);
    const midAbort = new AbortController();
    const running = hangingTools[0].execute("tc-mid-abort", {}, midAbort.signal);
    await new Promise((r) => setTimeout(r, 10));
    midAbort.abort();
    await expect(running).rejects.toMatchObject({ errorCode: "TOOL_ABORTED" });
    expect(abortCalls).toEqual([
      {
        sessionId: "s-1",
        toolCallId: "tc-mid-abort",
        toolName: "expert_acme_rust_rust_reviewer_deep_audit",
      },
    ]);
  });

  it("blocks planDraft and goalStage tool commits when beforeTurnFinish requests revision", async () => {
    const call = vi.fn().mockResolvedValue({
      action: "revise",
      message: "Include rollback steps in the plan.",
      reason: "missing_rollback",
    });
    const gate = new ExpertFinishGate("s-1", { call }, sampleExpert);

    const outcome = await evaluateExpertToolCommitGate(gate, sampleExpert, "t-1", "planDraft", {
      planTitle: "Refactor",
      planMarkdown: "# Plan\nDo work",
    });
    expect(outcome).toBeDefined();
    expect(outcome?.isError).toBe(true);
    expect(outcome?.details.errorCode).toBe("EXPERT_REVISION_REQUIRED");
    expect(outcome?.content[0].text).toContain("Include rollback steps");
    expect(call).toHaveBeenCalledWith(
      "experts.beforeTurnFinish",
      expect.objectContaining({
        sessionId: "s-1",
        context: expect.objectContaining({
          sessionId: "s-1",
          turnId: "t-1",
          surface: "planDraft",
          checkId: "plan-guard",
        }),
      }),
    );
  });

  it("runs same-turn delivery revision loop and accepts once Expert passes", async () => {
    let attempt = 0;
    const call = vi.fn().mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        return { action: "revise", message: "Add verification command output.", reason: "no_proof" };
      }
      return { action: "accept", summary: "Verified" };
    });
    const gate = new ExpertFinishGate("s-1", { call }, sampleExpert);
    let text = "Initial answer";
    const continueWithRevision = vi.fn().mockImplementation(async () => {
      text = "Updated answer with PASS";
      return true;
    });

    const ok = await runExpertDeliveryLoop({
      turnId: "t-1",
      gate,
      expert: sampleExpert,
      isStopped: () => false,
      hasPendingSteering: () => false,
      latestAssistantText: () => text,
      drainSteeringAndRecover: async () => true,
      continueWithRevision,
      onBlocked: vi.fn(),
    });
    expect(ok).toBe(true);
    expect(continueWithRevision).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("excludes all expert_* and expert_mcp_* names from inherited subagent catalogs and puts role tools inside delegateTools", () => {
    const expertWithMainPrivate: RuntimeExpertConfig = {
      ...sampleExpert,
      mainPrivateTools: sampleExpert.roleGrants.main.tools,
      mainPrivateMcpTools: sampleExpert.roleGrants.main.mcpTools,
    };
    const filtered = filterNonExpertToolNames(
      [
        "Read",
        "Grep",
        "expert_acme_rust_rust_reviewer_lint_check",
        "expert_custom_tool",
        "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
        "plugin_other",
        "mcp_global_search",
      ],
      expertWithMainPrivate,
    );
    expect(filtered).toEqual(["Read", "Grep", "plugin_other", "mcp_global_search"]);

    const dummySkill = { name: "Skill", label: "Skill", description: "Load skill", parameters: {} as any, execute: vi.fn() };
    const host: ExpertHostCaller = { call: vi.fn() };
    const overlay = assembleExpertSubagentTools({
      expert: expertWithMainPrivate,
      roleName: "auditor",
      sessionId: "s-1",
      host,
      baseTools: [],
      skillTool: dummySkill as any,
    });
    expect(overlay.hasRoleSkills).toBe(true);
    expect(overlay.rolePrivateTools.map((t) => t.name)).toEqual([
      "expert_acme_rust_rust_reviewer_deep_audit",
    ]);
    expect(overlay.rolePrivateMcpTools.map((t) => t.name)).toEqual([
      "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
    ]);
    // Both rolePrivateTools and rolePrivateMcpTools are included directly inside delegateTools so scopeDelegateTools wraps them!
    expect(overlay.delegateTools.map((t) => t.name)).toEqual([
      "Skill",
      "expert_acme_rust_rust_reviewer_deep_audit",
      "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
    ]);
    expect(overlay.declaredToolNames).toEqual(overlay.delegateTools.map((t) => t.name));

    // In contractMode (e.g. planTaskActive), expert_mcp_* and Skill are excluded while planSafeActions private tools stay.
    const contractOverlay = assembleExpertSubagentTools({
      expert: expertWithMainPrivate,
      roleName: "auditor",
      sessionId: "s-1",
      host,
      baseTools: [],
      skillTool: dummySkill as any,
      contractMode: true,
    });
    expect(contractOverlay.hasRoleSkills).toBe(false);
    expect(contractOverlay.rolePrivateMcpTools).toEqual([]);
    expect(contractOverlay.delegateTools.map((t) => t.name)).toEqual([
      "expert_acme_rust_rust_reviewer_deep_audit",
    ]);

    const outsider = assembleExpertSubagentTools({
      expert: expertWithMainPrivate,
      roleName: "outsider",
      sessionId: "s-1",
      host,
      baseTools: [],
      skillTool: dummySkill as any,
    });
    expect(outsider.hasRoleSkills).toBe(false);
    expect(outsider.declaredToolNames).toEqual([]);
  });

  it("unblocks hanging beforeTurnFinish immediately on invalidateInFlight and drains steer in runExpertDeliveryLoop", async () => {
    let steerQueued = false;
    let calls = 0;
    let latestText = "Initial draft";
    const call = vi.fn().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return await new Promise(() => {});
      }
      return { action: "accept" };
    });
    const gate = new ExpertFinishGate("s-1", { call }, sampleExpert, {
      hasPendingSteering: () => steerQueued,
    });

    const drainSteeringAndRecover = vi.fn().mockImplementation(async () => {
      steerQueued = false;
      latestText = "Steered answer";
      return true;
    });

    const loopPromise = runExpertDeliveryLoop({
      turnId: "t-steer",
      gate,
      expert: sampleExpert,
      isStopped: () => false,
      hasPendingSteering: () => steerQueued,
      latestAssistantText: () => latestText,
      drainSteeringAndRecover,
      continueWithRevision: vi.fn(),
      onBlocked: vi.fn(),
    });

    await new Promise((r) => setTimeout(r, 15));
    steerQueued = true;
    gate.invalidateInFlight();

    const completed = await loopPromise;
    expect(completed).toBe(true);
    expect(drainSteeringAndRecover).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("routes main & subagent Expert private/MCP tools through DesktopAgentRuntime tools.execute and wraps subagent tools in scopeDelegateTools", async () => {
    const hostCall = vi.fn().mockResolvedValue({ ok: true, content: { ok: true } });
    const expert: RuntimeExpertConfig = {
      ...sampleExpert,
      mainPrivateTools: sampleExpert.roleGrants.main.tools,
      mainPrivateMcpTools: sampleExpert.roleGrants.main.mcpTools,
    };
    const auditorSubagent: SubagentDefinition = {
      name: "auditor", description: "Rust auditor", prompt: "Audit unsafe code",
      tools: ["Read"], permission: "ask", source: "user",
    };

    const runtime = new DesktopAgentRuntime({
      host: { call: hostCall, onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "s-rt-1", turnId: "turn-main-1", mode: "agent",
      provider: testProvider, commandShell: testShell, thinkingLevel: "off",
      expert, subagents: [auditorSubagent], onEvent: () => {},
    });

    // Main private tool & private MCP tool are in toolCatalog and route through tools.execute with expertRole="main".
    const mainPrivate = (runtime as any).toolCatalog.get("expert_acme_rust_rust_reviewer_lint_check");
    const mainMcp = (runtime as any).toolCatalog.get("expert_mcp_acme_rust_rust_reviewer_bench_run_bench");
    expect(mainPrivate).toBeDefined();
    expect(mainMcp).toBeDefined();

    await mainPrivate.execute("call-main-1", { action: "scan" });
    expect(hostCall).toHaveBeenCalledWith("tools.execute", expect.objectContaining({
      sessionId: "s-rt-1", turnId: "turn-main-1", toolCallId: "call-main-1",
      toolName: "expert_acme_rust_rust_reviewer_lint_check",
      declaredRisk: "low", planSafeActions: ["scan"],
      ptcBinding: "acme.rust:rust-reviewer:2.0.0:gen-42:main", expertRole: "main",
    }));

    await mainMcp.execute("call-main-mcp-1", { filter: "all" });
    expect(hostCall).toHaveBeenCalledWith("tools.execute", expect.objectContaining({
      sessionId: "s-rt-1", turnId: "turn-main-1", toolCallId: "call-main-mcp-1",
      toolName: "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
      ptcBinding: "expert-mcp:acme.rust:rust-reviewer:2.0.0:gen-42:bench:run_bench", expertRole: "main",
    }));

    // Main Expert private tool honors AbortSignal through DesktopAgentRuntime's standard tools.abort path.
    const abortController = new AbortController();
    let resolveAbortedExec!: (val: unknown) => void;
    hostCall.mockImplementationOnce(() => new Promise((resolve) => { resolveAbortedExec = resolve; }));
    const pendingMain = mainPrivate.execute("call-main-abort", { action: "scan" }, abortController.signal);
    await new Promise((r) => setTimeout(r, 5));
    abortController.abort();
    expect(hostCall).toHaveBeenCalledWith("tools.abort", {
      sessionId: "s-rt-1", toolCallId: "call-main-abort", toolName: "expert_acme_rust_rust_reviewer_lint_check",
    });
    resolveAbortedExec({ ok: false, errorCode: "TOOL_ABORTED", content: { error: "aborted" } });
    expect((await pendingMain).isError).toBe(true);

    // Subagent tools assembled via assembleExpertSubagentTools + scopeDelegateTools carry expertRole="auditor" & permissionScope="ask".
    const overlay = assembleExpertSubagentTools({
      expert, roleName: auditorSubagent.name, sessionId: "s-rt-1", host: { call: hostCall },
      baseTools: [], skillTool: (runtime as any).skillTool, turnId: "turn-main-1", mode: "agent",
      contractMode: false, execTool: (runtime as any).execPluginToolDef,
    });
    const scoped = (runtime as any).scopeDelegateTools(
      overlay.delegateTools, auditorSubagent, "delegation-1", undefined, undefined, undefined,
    ) as Array<{ name: string; execute: (...args: any[]) => Promise<any> }>;

    const scopedAudit = scoped.find((t) => t.name === "expert_acme_rust_rust_reviewer_deep_audit")!;
    const scopedMcp = scoped.find((t) => t.name === "expert_mcp_acme_rust_rust_reviewer_bench_run_bench")!;
    expect(scopedAudit).toBeDefined();
    expect(scopedMcp).toBeDefined();

    await scopedAudit.execute("call-sub-1", { path: "src/lib.rs" });
    expect(hostCall).toHaveBeenCalledWith("tools.execute", expect.objectContaining({
      toolCallId: "call-sub-1", toolName: "expert_acme_rust_rust_reviewer_deep_audit",
      declaredRisk: "medium", planSafeActions: ["inspect"], permissionScope: "ask", expertRole: "auditor",
    }));

    await scopedMcp.execute("call-sub-mcp-1", { filter: "unsafe" });
    expect(hostCall).toHaveBeenCalledWith("tools.execute", expect.objectContaining({
      toolCallId: "call-sub-mcp-1", toolName: "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
      permissionScope: "ask", expertRole: "auditor",
    }));

    await runtime.dispose();
  });

  it("hides write tools and expert_mcp_* while exposing SubmitPlan, planSafeActions, and Plan prompt when planTaskActive === true", async () => {
    const expert: RuntimeExpertConfig = {
      ...sampleExpert,
      mainPrivateTools: sampleExpert.roleGrants.main.tools,
      mainPrivateMcpTools: sampleExpert.roleGrants.main.mcpTools,
    };

    for (const baseMode of ["agent", "ptc"] as const) {
      const runtime = new DesktopAgentRuntime({
        host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
        sessionId: `s-plan-${baseMode}`,
        mode: baseMode,
        planTaskActive: true,
        provider: testProvider,
        commandShell: testShell,
        thinkingLevel: "off",
        expert,
        pluginTools: [
          { name: "plugin_mutating", description: "mutates", parameters: {} },
          { name: "plugin_readonly", description: "inspects", parameters: {}, planSafeActions: ["read"] },
        ],
        onEvent: () => {},
      });

      const toolNames = ((runtime as any).agent.state.tools as Array<{ name: string }>).map((t) => t.name);
      const catalogNames = [...(runtime as any).toolCatalog.keys()];

      expect(toolNames).toContain("SubmitPlan");
      expect(toolNames).toContain("Read");
      expect(toolNames).toContain("plugin_readonly");
      expect(toolNames.includes("expert_acme_rust_rust_reviewer_lint_check")).toBe(baseMode === "agent");

      for (const forbidden of [
        "Write",
        "Edit",
        "TodoWrite",
        "EnterPlanMode",
        "codemode",
        "Task",
        "plugin_mutating",
        "expert_acme_rust_rust_reviewer_apply_fix",
        "expert_mcp_acme_rust_rust_reviewer_bench_run_bench",
      ]) {
        expect(toolNames).not.toContain(forbidden);
        expect(catalogNames).not.toContain(forbidden);
      }

      const systemPrompt = (runtime as any).agent.state.systemPrompt as string;
      expect(systemPrompt).toContain("You are operating in Plan mode");
      expect(systemPrompt).toContain("SubmitPlan");
      expect(systemPrompt).toContain("You are the Rust Reviewer Expert.");

      await runtime.dispose();
    }
  });

  it("retains PTC projection through approval and ToolSearch activation", async () => {
    const expert = { ...sampleExpert, checks: [], mainPrivateTools: sampleExpert.roleGrants.main.tools,
      mainPrivateMcpTools: sampleExpert.roleGrants.main.mcpTools };
    const runtime = new DesktopAgentRuntime({
      host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "ptc-plan", mode: "ptc", planTaskActive: true, provider: testProvider,
      commandShell: testShell, thinkingLevel: "off", expert, onEvent: () => {},
    });
    const agent = runtime["agent"];
    const requests: string[][] = [];
    vi.spyOn(agent, "continue").mockImplementation(async () => {
      const search = agent.state.tools.find(tool => tool.name === "ToolSearch");
      for (const tool of [...expert.mainPrivateTools, ...(expert.mainPrivateMcpTools ?? [])]) {
        await search?.execute("search", { query: tool.fullName });
      }
      const request = runtime["prepareModelRequest"](runtime["rebuiltAgentContext"]());
      requests.push((request.context?.tools ?? []).map(tool => tool.name));
    });
    try {
      await runtime.executeApprovedPlan({
        id: "exec", proposalId: "prop", sessionId: "ptc-plan", kind: "plan", title: "Implement",
        question: "Proceed?", plan: "# Approved", targetPermissionMode: "ask", state: "running",
        artifact: { relativePath: ".pi/plan/prop.md", sha256: "abc", sizeBytes: 10 },
      }, "turn-exec");
      expect(runtime.getMode()).toBe("ptc");
      expect(requests[0]).toEqual(expect.arrayContaining(["ToolSearch", "codemode"]));
      expect(requests[0].filter(name => name.startsWith("expert_") || name === "Write")).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps static system prompt cache-stable on beforeTurnFinish('revise') and appends reminder only to compaction checkpoints (P0-8)", async () => {
    let checkCalls = 0;
    const events: AgentEventEnvelope[] = [];
    const hostCall = vi.fn(async (method: string) => {
      if (method === "experts.beforeTurnFinish") {
        checkCalls += 1;
        if (checkCalls === 1) {
          return { action: "revise", reason: "missing_tests", message: "Add tests before finishing." };
        }
        return { action: "accept" };
      }
      return { ok: true };
    });

    const runtime = new DesktopAgentRuntime({
      host: { call: hostCall, onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "s-p08",
      turnId: "t-p08",
      mode: "agent",
      provider: testProvider,
      commandShell: testShell,
      thinkingLevel: "off",
      expert: sampleExpert,
      onEvent: (e) => events.push(e),
    });

    const initialPrompt = (runtime as any).agent.state.systemPrompt as string;
    const initialSections = JSON.stringify((runtime as any).composedSections);
    let promptDuringRevision: string | undefined;
    let checkpointSummaryDuringRevision: string | undefined;

    (runtime as any).suppressExpertCheckRunEnd = true;
    (runtime as any).prepareUpcomingModelRequest = vi.fn().mockResolvedValue(undefined);
    (runtime as any).waitForIdleAndSteering = vi.fn().mockResolvedValue(undefined);
    (runtime as any).runPendingRecoveries = vi.fn().mockResolvedValue(true);
    (runtime as any).resumeAfterDelegations = vi.fn().mockResolvedValue(undefined);
    (runtime as any).agent.continue = vi.fn().mockImplementation(async () => {
      promptDuringRevision = (runtime as any).agent.state.systemPrompt;
      // Simulate mid-turn compaction checkpoint creation while activeRevisionNotice is set.
      const checkpoint = (runtime as any).createCheckpoint(
        {
          firstKeptEntryId: "m-1",
          tokensBefore: 1000,
          retainedTail: [],
          fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        },
        "m-1",
        "Compacted summary body",
      );
      checkpointSummaryDuringRevision = checkpoint.summary;
    });

    await (runtime as any).runExpertDeliveryCheck();

    expect(checkCalls).toBe(2);
    // Static system prompt prefix must NEVER mutate during revision!
    expect(promptDuringRevision).toBe(initialPrompt);
    expect((runtime as any).agent.state.systemPrompt).toBe(initialPrompt);
    expect(JSON.stringify((runtime as any).composedSections)).toBe(initialSections);
    // Post-compaction continuation summary DOES carry the Expert revision reminder!
    expect(checkpointSummaryDuringRevision).toContain("Compacted summary body");
    expect(checkpointSummaryDuringRevision).toContain("Add tests before finishing.");
    // Standalone helper avoids duplicating the reminder.
    expect(appendExpertCompactionReminder("Summary", undefined)).toBe("Summary");
    expect(events.some((e) => e.event.type === "agent_end")).toBe(true);

    await runtime.dispose();
  });

  it("runs beforeTurnFinish('delivery') on executeApprovedPlan, resets suppressExpertCheckRunEnd on error, clears activity onBlocked, and cancels confirmations on dispose", async () => {
    const checkCalls: Array<Record<string, unknown>> = [];
    const hostCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "experts.beforeTurnFinish") {
        checkCalls.push(params ?? {});
        return { action: "accept" };
      }
      if (method === "experts.confirmations.cancel") {
        return { cancelled: 1 };
      }
      return { ok: true };
    });

    const events: AgentEventEnvelope[] = [];
    const runtime = new DesktopAgentRuntime({
      host: { call: hostCall, onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "s-plan-exec",
      mode: "agent",
      planTaskActive: true,
      provider: testProvider,
      commandShell: testShell,
      thinkingLevel: "off",
      expert: sampleExpert,
      onEvent: (e) => events.push(e),
    });

    (runtime as any).prepareUpcomingModelRequest = vi.fn().mockResolvedValue(undefined);
    (runtime as any).checkFirstRequestBudget = vi.fn();
    (runtime as any).waitForIdleAndSteering = vi.fn().mockResolvedValue(undefined);
    (runtime as any).runPendingRecoveries = vi.fn().mockResolvedValue(true);
    (runtime as any).resumeAfterDelegations = vi.fn().mockResolvedValue(undefined);
    (runtime as any).agent.continue = vi.fn().mockResolvedValue(undefined);

    const execution: PlanExecution = {
      id: "plan-1",
      proposalId: "prop-1",
      sessionId: "s-plan-exec",
      kind: "plan",
      title: "Ship feature",
      question: "Proceed?",
      plan: "# Plan\nImplement X",
      targetPermissionMode: "ask",
      state: "running",
      artifact: { relativePath: ".pi/plan/plan-1.md", sha256: "abc", sizeBytes: 18 },
    };

    await runtime.executeApprovedPlan(execution, "turn-plan-exec-1");

    expect(checkCalls).toHaveLength(1);
    expect((checkCalls[0].context as any).surface).toBe("delivery");
    expect((checkCalls[0].context as any).turnId).toBe("turn-plan-exec-1");
    expect((runtime as any).suppressExpertCheckRunEnd).toBe(false);
    // Executing an approved plan clears planTaskActive and restores Agent-level tools (Write/Edit).
    expect(((runtime as any).agent.state.tools as Array<{ name: string }>).map((t) => t.name)).toContain("Write");
    expect(events.some((e) => e.event.type === "agent_end")).toBe(true);

    // Early return from runPendingRecoveries() in executeApprovedPlan must still reset suppressExpertCheckRunEnd in finally.
    (runtime as any).runPendingRecoveries = vi.fn().mockImplementation(async () => {
      (runtime as any).terminateParentTurn();
      return false;
    });
    await runtime.executeApprovedPlan(execution, "turn-plan-exec-2");
    expect((runtime as any).suppressExpertCheckRunEnd).toBe(false);

    // Early return from runPendingRecoveries() or turnHadError in prompt() must also reset suppressExpertCheckRunEnd in finally.
    (runtime as any).batchPlanner.negotiate = vi.fn().mockResolvedValue(undefined);
    (runtime as any).agent.prompt = vi.fn().mockResolvedValue(undefined);
    await runtime.prompt("hello", undefined, "turn-prompt-early-1");
    expect((runtime as any).suppressExpertCheckRunEnd).toBe(false);

    (runtime as any).runPendingRecoveries = vi.fn().mockImplementation(async () => {
      (runtime as any).turnHadError = true;
      return true;
    });
    await runtime.prompt("hello 2", undefined, "turn-prompt-early-2");
    expect((runtime as any).suppressExpertCheckRunEnd).toBe(false);

    // onBlocked must clear agentActivity so getStatus().isRunning becomes false.
    const blockedHostCall = vi.fn(async (method: string) => {
      if (method === "experts.beforeTurnFinish") {
        return { action: "blocked", reason: "Policy violation" };
      }
      if (method === "experts.confirmations.request") {
        return await new Promise(() => {});
      }
      if (method === "experts.confirmations.cancel") {
        return { cancelled: 1 };
      }
      return { ok: true };
    });
    const blockedRuntime = new DesktopAgentRuntime({
      host: { call: blockedHostCall, onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "s-blocked",
      turnId: "t-blocked",
      mode: "agent",
      provider: testProvider,
      commandShell: testShell,
      thinkingLevel: "off",
      expert: sampleExpert,
      onEvent: () => {},
    });
    (blockedRuntime as any).suppressExpertCheckRunEnd = true;
    (blockedRuntime as any).setAgentActivity({ phase: "expert-checking", since: Date.now(), expertLabel: sampleExpert.label });
    await (blockedRuntime as any).runExpertDeliveryCheck();
    expect(blockedRuntime.getStatus().activity).toBeUndefined();
    expect(blockedRuntime.getStatus().isRunning).toBe(false);

    // dispose() must invalidateInFlight() and cancel pending host confirmations.
    const confirmHostCall = vi.fn(async (method: string) => {
      if (method === "experts.beforeTurnFinish") {
        return {
          action: "requestConfirmation",
          confirmation: {
            title: "Confirm?",
            summary: "Pending confirmation",
            actions: [{ id: "ok", label: "OK" }],
          },
        };
      }
      if (method === "experts.confirmations.request") {
        return await new Promise(() => {});
      }
      if (method === "experts.confirmations.cancel") {
        return { cancelled: 1 };
      }
      return { ok: true };
    });
    const disposeRuntime = new DesktopAgentRuntime({
      host: { call: confirmHostCall, onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "s-dispose",
      turnId: "t-dispose",
      mode: "agent",
      provider: testProvider,
      commandShell: testShell,
      thinkingLevel: "off",
      expert: sampleExpert,
      onEvent: () => {},
    });
    const evalPromise = (disposeRuntime as any).expertFinishGate.evaluate("t-dispose", "delivery", { assistantText: "hi" });
    await new Promise((r) => setTimeout(r, 10));
    await disposeRuntime.dispose();
    expect(await evalPromise).toEqual({ outcome: "aborted" });
    expect(confirmHostCall).toHaveBeenCalledWith("experts.confirmations.cancel", { sessionId: "s-dispose" });

    await runtime.dispose();
    await blockedRuntime.dispose();
  });
});
