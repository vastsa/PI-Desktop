import { describe, expect, it } from "vitest";
import {
  CURRENT_SESSION_EPOCH,
  EXPERT_REVISION_LOOP_GUARD_THRESHOLD,
  GOAL_BLOCKED_AFTER_CONSECUTIVE_ROUNDS,
  GOAL_DEFAULT_MAX_ROUNDS,
  expertAllowsBaseMode,
  isBaseMode,
  isTaskSlotOccupied,
  normalizeBaseMode,
  normalizeExpertBaseModes,
  resolveBaseModeForExpert,
  resolvePluginExpertVersion,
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
});
