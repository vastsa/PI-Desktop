import { describe, expect, it, vi } from "vitest";
import {
  ExpertFinishGate,
  candidateDigestOf,
  formatExpertRevisionMessage,
  type RuntimeExpertConfig,
} from "./expert-finish-gate.js";

function makeExpert(checks: RuntimeExpertConfig["checks"]): RuntimeExpertConfig {
  return {
    pluginId: "acme.expert",
    expertId: "qa-gate",
    label: "QA Expert",
    version: "1.0.0",
    generation: "gen-1",
    checks,
    mainPrivateTools: [],
    mainSkills: [],
    roleGrants: {},
    inheritGlobalSubagents: true,
    localSubagents: [],
  };
}

describe("ExpertFinishGate (D6)", () => {
  it("runs beforeTurnFinish, emits revision with compaction reminder, and accepts once fixed", async () => {
    let callCount = 0;
    const host: { call: <T = unknown>(m: string, p?: Record<string, unknown>) => Promise<T> } = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "experts.beforeTurnFinish") {
          callCount += 1;
          if (callCount === 1) {
            return { action: "revise", reason: "Tests missing", message: "Add unit tests for edge case." } as any;
          }
          expect((params?.context as any).revisionCount).toBe(1);
          return { action: "accept", evidence: "All tests pass" } as any;
        }
        throw new Error(`unexpected method: ${method}`);
      }) as any,
    };

    const gate = new ExpertFinishGate("s-1", host, makeExpert([{ id: "tests", appliesTo: ["delivery"] }]));
    gate.beginTurn();

    const first = await gate.evaluate("t-1", "delivery", { assistantText: "Done without tests" });
    expect(first).toEqual({
      outcome: "revise",
      checkId: "tests",
      reason: "Tests missing",
      message: "Add unit tests for edge case.",
      revisionCount: 1,
    });
    expect(gate.compactionReminderNotice()).toContain("Add unit tests for edge case.");

    const second = await gate.evaluate("t-1", "delivery", { assistantText: "Done with tests" });
    expect(second).toEqual({ outcome: "accept" });
    expect(gate.compactionReminderNotice()).toBeUndefined();

    // Cached digest avoids redundant re-check on identical candidate
    const third = await gate.evaluate("t-1", "delivery", { assistantText: "Done with tests" });
    expect(third).toEqual({ outcome: "accept" });
    expect(callCount).toBe(2);
  });

  it("handles requestConfirmation and passes user reply back into the same check", async () => {
    const host: { call: <T = unknown>(m: string, p?: Record<string, unknown>) => Promise<T> } = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "experts.beforeTurnFinish") {
          const ctx = params?.context as any;
          if (!ctx.confirmationReply) {
            return {
              action: "requestConfirmation",
              confirmation: {
                title: "Latency is 230ms (target 200ms)",
                summary: "Accept or keep optimizing?",
                actions: [
                  { id: "accept", label: "Accept", variant: "primary" },
                  { id: "optimize", label: "Optimize further", allowNote: true },
                ],
              },
            };
          }
          expect(ctx.confirmationReply).toEqual({
            confirmationId: "conf-1",
            actionId: "accept",
            note: "Good enough for v1",
          });
          return { action: "accept" };
        }
        if (method === "experts.confirmations.request") {
          return { status: "resolved", confirmationId: "conf-1", actionId: "accept", note: "Good enough for v1" };
        }
        throw new Error(`unexpected ${method}`);
      }) as any,
    };

    const gate = new ExpertFinishGate("s-1", host, makeExpert([{ id: "perf", appliesTo: ["delivery"] }]));
    const res = await gate.evaluate("t-1", "delivery", { assistantText: "Benchmark 230ms" });
    expect(res).toEqual({ outcome: "accept" });
  });

  it("triggers suspected-loop confirmation pause at multiples of threshold (256 in prod)", async () => {
    let stopOnSecondPause = false;
    const confirmationCalls: Array<Record<string, unknown>> = [];
    const host: { call: <T = unknown>(m: string, p?: Record<string, unknown>) => Promise<T> } = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "experts.beforeTurnFinish") {
          return { action: "revise", reason: "Still failing", message: "Fix again" };
        }
        if (method === "experts.confirmations.request") {
          confirmationCalls.push(params ?? {});
          return {
            status: "resolved",
            confirmationId: `loop-${confirmationCalls.length}`,
            actionId: stopOnSecondPause ? "stop" : "continue",
          };
        }
        throw new Error(`unexpected ${method}`);
      }) as any,
    };

    // Use threshold=3 to verify exact multiple-of-N semantics without 512 iterations.
    const gate = new ExpertFinishGate(
      "s-1",
      host,
      makeExpert([{ id: "lint", appliesTo: ["delivery"] }]),
      {},
      { loopGuardThreshold: 3 },
    );

    // Revisions 1 & 2: no loop guard pause (Expert controls normal count)
    expect((await gate.evaluate("t-1", "delivery", { assistantText: "v1" })).outcome).toBe("revise");
    expect((await gate.evaluate("t-1", "delivery", { assistantText: "v2" })).outcome).toBe("revise");
    expect(confirmationCalls).toHaveLength(0);

    // Revision 3 (1x threshold): triggers revision_loop_guard, user chooses "continue"
    expect((await gate.evaluate("t-1", "delivery", { assistantText: "v3" })).outcome).toBe("revise");
    expect(confirmationCalls).toHaveLength(1);
    expect(confirmationCalls[0].kind).toBe("revision_loop_guard");

    // Revisions 4 & 5: continue uninterrupted
    expect((await gate.evaluate("t-1", "delivery", { assistantText: "v4" })).outcome).toBe("revise");
    expect((await gate.evaluate("t-1", "delivery", { assistantText: "v5" })).outcome).toBe("revise");

    // Revision 6 (2x threshold): user chooses "stop" -> blocked
    stopOnSecondPause = true;
    const stopped = await gate.evaluate("t-1", "delivery", { assistantText: "v6" });
    expect(stopped.outcome).toBe("blocked");
    expect(confirmationCalls).toHaveLength(2);
  });

  it("discards stale check results when invalidated by Abort or Steer", async () => {
    let resolveCheck!: (val: unknown) => void;
    const host: { call: <T = unknown>(m: string, p?: Record<string, unknown>) => Promise<T> } = {
      call: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveCheck = resolve;
          }),
      ) as any,
    };
    const gate = new ExpertFinishGate("s-1", host, makeExpert([{ id: "slow", appliesTo: ["delivery"] }]));
    const pending = gate.evaluate("t-1", "delivery", { assistantText: "draft" });
    gate.invalidateInFlight();
    resolveCheck({ action: "revise", message: "late feedback" });
    expect(await pending).toEqual({ outcome: "aborted" });
    expect(gate.getRevisionCount()).toBe(0);
  });

  it("formats Expert-attributed revision message and stable candidate digests", () => {
    const formatted = formatExpertRevisionMessage("Rust Expert", "2.0.0", "clippy", "Fix unused import", "Clippy warning");
    expect(formatted).toContain('expert="Rust Expert"');
    expect(formatted).toContain("Clippy warning");
    expect(candidateDigestOf("planDraft", { planMarkdown: "# A" })).not.toBe(
      candidateDigestOf("planDraft", { planMarkdown: "# B" }),
    );
  });
});
