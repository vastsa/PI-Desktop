import { describe, expect, it } from "vitest";
import { ErrorCodes } from "./errors.js";
import { DEFAULT_RPC_TIMEOUT_MS, rpcTimeoutMs } from "./rpc-timeouts.js";
import {
  CURRENT_SESSION_EPOCH,
  EXPERT_REVISION_LOOP_GUARD_THRESHOLD,
  GOAL_BLOCKED_AFTER_CONSECUTIVE_ROUNDS,
  GOAL_DEFAULT_MAX_ROUNDS,
  expertAllowsBaseMode,
  expertPrivateMcpToolWireName,
  isBaseMode,
  isTaskSlotOccupied,
  normalizeBaseMode,
  normalizeExpertBaseModes,
  resolveBaseModeForExpert,
  resolvePluginExpertVersion,
  type ExpertPrivateMcpToolDescriptor,
  type ExpertSidecarPayload,
} from "./session-experts.js";

describe("session-experts shared contracts", () => {
  it("exposes locked DSH Goal defaults, epoch 2, and 256-revision loop guard", () => {
    expect(CURRENT_SESSION_EPOCH).toBe(2);
    expect(GOAL_DEFAULT_MAX_ROUNDS).toBe(256);
    expect(GOAL_BLOCKED_AFTER_CONSECUTIVE_ROUNDS).toBe(3);
    expect(EXPERT_REVISION_LOOP_GUARD_THRESHOLD).toBe(256);
  });

  it("normalizes orthogonal base modes without conflating Plan/Goal", () => {
    expect(isBaseMode("agent")).toBe(true);
    expect(isBaseMode("ptc")).toBe(true);
    expect(isBaseMode("plan")).toBe(false);
    expect(isBaseMode("goal")).toBe(false);
    expect(normalizeBaseMode("ptc")).toBe("ptc");
    expect(normalizeBaseMode("plan")).toBe("agent");
    expect(normalizeBaseMode("goal")).toBe("agent");
  });

  it("treats paused and blocked Goal as occupying the unique task slot", () => {
    expect(isTaskSlotOccupied({ kind: "none" })).toBe(false);
    expect(isTaskSlotOccupied({ kind: "plan", phase: "writing" })).toBe(true);
    expect(isTaskSlotOccupied({ kind: "plan", phase: "awaiting_approval" })).toBe(true);
    expect(isTaskSlotOccupied({ kind: "goal", phase: "running" })).toBe(true);
    expect(isTaskSlotOccupied({ kind: "goal", phase: "paused" })).toBe(true);
    expect(isTaskSlotOccupied({ kind: "goal", phase: "blocked" })).toBe(true);
    expect(isTaskSlotOccupied({ kind: "goal", phase: "completed" })).toBe(false);
    expect(isTaskSlotOccupied({ kind: "goal", phase: "terminated" })).toBe(false);
  });

  it("defaults Experts to orthogonal support for both agent and ptc", () => {
    const policy = normalizeExpertBaseModes(undefined);
    expect(policy.allowed).toEqual(["agent", "ptc"]);
    expect(expertAllowsBaseMode(policy, "agent")).toBe(true);
    expect(expertAllowsBaseMode(policy, "ptc")).toBe(true);
    expect(resolveBaseModeForExpert("ptc", policy)).toBe("ptc");

    const ptcOnly = normalizeExpertBaseModes({ allowed: ["ptc"], preferred: "ptc" });
    expect(expertAllowsBaseMode(ptcOnly, "agent")).toBe(false);
    expect(resolveBaseModeForExpert("agent", ptcOnly)).toBe("ptc");
  });

  it("resolves exact retained version vs smooth auto-upgrade to latest", () => {
    expect(resolvePluginExpertVersion(["1.0.0", "2.0.0"], "2.0.0", "1.0.0")).toEqual({
      mode: "exact",
      version: "1.0.0",
    });
    expect(resolvePluginExpertVersion(["2.0.0"], "2.0.0", "1.0.0")).toEqual({
      mode: "upgraded",
      fromVersion: "1.0.0",
      version: "2.0.0",
    });
  });

  it("keeps experts.confirmations.request and experts.beforeTurnFinish RPC timeouts unbounded", () => {
    expect(rpcTimeoutMs("experts.confirmations.request", {})).toBeUndefined();
    expect(rpcTimeoutMs("experts.beforeTurnFinish", {})).toBeUndefined();
    expect(rpcTimeoutMs("experts.privateTool.execute", {})).toBe(DEFAULT_RPC_TIMEOUT_MS);
  });

  it("registers all Session Expert, retirement, and epoch migration ErrorCodes", () => {
    expect(ErrorCodes.MODES_RETIRED).toBe("MODES_RETIRED");
    expect(ErrorCodes.EXPERT_CHECK_FAILED).toBe("EXPERT_CHECK_FAILED");
    expect(ErrorCodes.EXPERT_REVISION_REQUIRED).toBe("EXPERT_REVISION_REQUIRED");
    expect(ErrorCodes.PLAN_EXITED_KEEP_FILE).toBe("PLAN_EXITED_KEEP_FILE");
    expect(ErrorCodes.EPOCH_MIGRATED).toBe("EPOCH_MIGRATED");
  });

  it("formats expert_mcp_* wire names and types ExpertPrivateMcpToolDescriptor cleanly", () => {
    const fullName = expertPrivateMcpToolWireName(
      "pi.expert-rust",
      "rust-reviewer",
      "perf-srv",
      "run-bench",
    );
    expect(fullName).toBe("expert_mcp_pi_expert_rust_rust_reviewer_perf_srv_run_bench");

    const mcpTool: ExpertPrivateMcpToolDescriptor = {
      serverId: "perf-srv",
      toolName: "run-bench",
      fullName,
      description: "Run benchmark",
      schema: { type: "object", properties: {} },
      ptcBinding: "expert_mcp:pi.expert-rust:rust-reviewer:2.0.0:gen1:perf-srv:run-bench",
      expertPrivateMcp: true,
    };
    const payload: ExpertSidecarPayload = {
      pluginId: "pi.expert-rust",
      expertId: "rust-reviewer",
      label: "Rust Reviewer",
      version: "2.0.0",
      generation: "gen1",
      checks: [],
      mainPrivateTools: [],
      mainPrivateMcpTools: [mcpTool],
      mainSkills: [],
      roleGrants: {
        main: { tools: [], skills: [], mcp: ["perf-srv"], mcpTools: [mcpTool] },
      },
      inheritGlobalSubagents: true,
      localSubagents: [],
    };
    expect(payload.mainPrivateMcpTools?.[0]?.expertPrivateMcp).toBe(true);
  });

  it("truncates long expert_mcp_* wire names deterministically to 64 characters with hash suffix", () => {
    const a = expertPrivateMcpToolWireName(
      "com.example.very-long-plugin-identifier",
      "specialized-expert-name",
      "primary-database-mcp",
      "execute_complex_query_alpha",
    );
    const b = expertPrivateMcpToolWireName(
      "com.example.very-long-plugin-identifier",
      "specialized-expert-name",
      "primary-database-mcp",
      "execute_complex_query_beta",
    );
    expect(a.length).toBe(64);
    expect(b.length).toBe(64);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_]{55}_[0-9a-f]{8}$/);
    expect(
      expertPrivateMcpToolWireName(
        "com.example.very-long-plugin-identifier",
        "specialized-expert-name",
        "primary-database-mcp",
        "execute_complex_query_alpha",
      ),
    ).toBe(a);
  });
});
