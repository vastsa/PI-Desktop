import { describe, expect, it, vi } from "vitest";
import {
  assembleExpertSubagentTools,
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

const sampleExpert: RuntimeExpertConfig = {
  pluginId: "acme.rust",
  expertId: "rust-reviewer",
  label: "Rust Reviewer",
  version: "2.0.0",
  generation: "gen-42",
  mainPrivateTools: [],
  mainSkills: [],
  inheritGlobalSubagents: false,
  localSubagents: [],
  roleGrants: {
    main: {
      tools: [
        {
          name: "lint_check",
          fullName: "expert__acme_rust__rust_reviewer__lint_check",
          description: "Run v2 lint",
          risk: "low",
          schema: {},
          expertPrivate: true,
          ptcBinding: "acme.rust:rust-reviewer:2.0.0:gen-42:main",
        },
      ],
      skills: [
        {
          id: "expert:acme.rust/rust-reviewer/skills/audit.md",
          name: "Rust Audit",
          description: "Checks unsafe blocks",
        },
      ],
      mcp: [],
    },
    auditor: {
      tools: [
        {
          name: "deep_audit",
          fullName: "expert__acme_rust__rust_reviewer__deep_audit",
          description: "Audit unsafe FFI",
          risk: "medium",
          schema: {},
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
      mcp: [],
    },
  },
  checks: [
    { id: "delivery-guard", appliesTo: ["delivery"], required: true },
    { id: "plan-guard", appliesTo: ["planDraft"], required: true },
    { id: "goal-guard", appliesTo: ["goalStage"], required: true },
  ],
};

describe("Expert Runtime Bridge — PTC sandbox projection & role isolation (D6, D7)", () => {
  it("isolates role-scoped private tools and forwards exact role + ptcBinding generation", async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, content: { findings: 0 } });
    const host: ExpertHostCaller = { call };

    const auditorTools = buildExpertRolePrivateTools(sampleExpert, "auditor", "s-1", host);
    expect(auditorTools.map((t) => t.name)).toEqual([
      "expert__acme_rust__rust_reviewer__deep_audit",
    ]);

    // Undeclared roles receive zero private tools and zero skill guidance.
    expect(buildExpertRolePrivateTools(sampleExpert, "outsider", "s-1", host)).toEqual([]);
    expect(expertRoleSkillGuidance(sampleExpert, "outsider")).toBeUndefined();
    expect(expertRoleSkillGuidance(sampleExpert, "auditor")).toContain("Rust Audit");
    expect(expertRoleSkillGuidance(sampleExpert, "auditor")).not.toContain('role="');

    const res = await auditorTools[0].execute("tc-1", { path: "src/ffi.rs" });
    expect(call).toHaveBeenCalledWith("experts.privateTool.execute", {
      sessionId: "s-1",
      toolName: "expert__acme_rust__rust_reviewer__deep_audit",
      args: { path: "src/ffi.rs" },
      role: "auditor",
      ptcBinding: "acme.rust:rust-reviewer:2.0.0:gen-42:auditor",
    });
    expect(res.content[0]).toMatchObject({ type: "text" });
    expect((res.content[0] as { text: string }).text).toContain("findings");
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

  it("excludes main Expert private tools from inherited subagent catalogs and attaches Skill for role-granted skills", () => {
    const expertWithMainPrivate: RuntimeExpertConfig = {
      ...sampleExpert,
      mainPrivateTools: sampleExpert.roleGrants.main.tools,
    };
    const filtered = filterNonExpertToolNames(
      ["Read", "Grep", "expert__acme_rust__rust_reviewer__lint_check", "expert_custom_tool"],
      expertWithMainPrivate,
    );
    expect(filtered).toEqual(["Read", "Grep", "expert_custom_tool"]);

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
    expect(overlay.delegateTools.map((t) => t.name)).toEqual(["Skill"]);
    expect(overlay.rolePrivateTools.map((t) => t.name)).toEqual([
      "expert__acme_rust__rust_reviewer__deep_audit",
    ]);
    expect(overlay.declaredToolNames).toEqual([
      "Skill",
      "expert__acme_rust__rust_reviewer__deep_audit",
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
        // Simulate a slow check interrupted by user steer.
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

    // Give the slow check a tick to enter host.call, then queue steer and invalidate.
    await new Promise((r) => setTimeout(r, 15));
    steerQueued = true;
    gate.invalidateInFlight();

    const completed = await loopPromise;
    expect(completed).toBe(true);
    expect(drainSteeringAndRecover).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(2);
  });
});
