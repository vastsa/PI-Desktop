import { afterEach, describe, expect, it, vi } from "vitest";
import type { DelegationChain } from "./delegation-history.js";
import { safeDelegationFailure, terminalDelegationResult } from "./delegation-report.js";
import { DelegationRetryGate, nextFailureStreak } from "./delegation-retry.js";
import type { SubagentRunResult } from "./subagent.js";

const repeated = { count: 3, code: "PROVIDER_RATE_LIMITED" };
function chain(): DelegationChain {
  return {
    agentName: "tester", delegateSessionId: "worker", toolCallIds: ["a", "b", "c"],
    delegationIds: ["d1", "d2", "d3"], latestDelegationId: "d3", latestStatus: "failed",
    failureStreak: repeated, readFiles: [], readLineCount: 0, lastActivityAt: 1,
  };
}
const base: SubagentRunResult = {
  agentName: "tester", modelId: "local", thinkingLevel: "off", status: "completed",
  turns: 12, toolCalls: 30, report: "42 assertions, 2 failed.",
};
const run = { delegationId: "d3", stopRequested: false };
const raw = "private fixture provider response";

describe("terminal report boundaries", () => {
  it("delivers negative business findings without inheriting a recovered provider error", () => {
    const result = terminalDelegationResult(run, { ...base, error: { code: repeated.code, message: raw } });
    expect(result).toEqual({ ...base, reportKind: "final" });
    expect(nextFailureStreak(repeated, result.status, result.error?.code)).toBeUndefined();
  });
  it("does not promote system notes to a successful report", () => {
    const result = terminalDelegationResult(run, { ...base, report: "  " }, ["Worktree retained"]);
    expect(result).toMatchObject({ status: "failed", reportKind: "diagnostic", error: { code: "SUBAGENT_NO_REPORT" } });
    expect(result.report).toContain("Worktree retained");
  });
  it("caps long output but preserves both ends without inventing a model failure", () => {
    const report = `start${"x".repeat(12_000)}end`;
    const result = terminalDelegationResult(run, { ...base, report });
    expect(result.report).toHaveLength(12_000);
    expect(result.report).toMatch(/^start.*truncated.*end$/s);
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
  });
  it("preserves a timed-out run's output but counts only one terminal timeout", () => {
    const result = terminalDelegationResult(run, { ...base, status: "timed_out" });
    expect(result).toMatchObject({ report: base.report, reportKind: "partial", error: { code: "SUBAGENT_TIMEOUT" } });
    expect(nextFailureStreak(repeated, result.status, result.error?.code)).toEqual({ count: 1, code: "SUBAGENT_TIMEOUT" });
  });
  it("honors a user stop even if a parent interruption and a provider error race it", () => {
    const result = terminalDelegationResult({ ...run, stopRequested: true, parentErrorInterrupted: true },
      { ...base, status: "failed", error: { code: repeated.code, message: raw } });
    expect(result).toMatchObject({ status: "aborted", reportKind: "partial", report: base.report });
    expect(result.error).toBeUndefined();
  });
  it.each(["__proto__", "constructor", "toString", "UNKNOWN_VENDOR", repeated.code])("sanitizes %s diagnostics", code => {
    const diagnostic = safeDelegationFailure({ code, message: raw, resumeId: "bad\nvalue", charactersProduced: -1 });
    expect(diagnostic).toEqual({ code: code === repeated.code ? code : "SUBAGENT_UNKNOWN_FAILURE", message: expect.any(String) });
    expect(diagnostic.message.length).toBeGreaterThan(0);
    expect(diagnostic.message.length).toBeLessThanOrEqual(512);
    expect(diagnostic.message).not.toContain(raw);
  });
});

describe("same-chain confirmation boundaries", () => {
  afterEach(() => { vi.useRealTimers(); });
  it.each(["PROVIDER_ERROR", "SUBAGENT_UNKNOWN_FAILURE", "NETWORK_ERROR", "UNEXPECTED_DELEGATION_REJECTION", undefined])(
    "breaks a streak on ambiguous failure %s", code => {
      const interrupted = nextFailureStreak(repeated, "failed", code);
      expect(interrupted).toBeUndefined();
      expect(nextFailureStreak(interrupted, "failed", repeated.code)?.count).toBe(1);
    },
  );
  it.each(["expiry", "stop", "new turn", "tool cancellation"])("rejects a late approval after %s", async event => {
    vi.useFakeTimers();
    const gate = new DelegationRetryGate();
    const call = new AbortController();
    let resolveAnswer!: (value: string[][]) => void;
    const answer = new Promise<string[][]>(resolve => { resolveAnswer = resolve; });
    const attempt = gate.approve({ sessionId: "s", toolCallId: "retry", chain: chain(), signal: call.signal,
      ask: () => answer });
    if (event === "expiry") await vi.advanceTimersByTimeAsync(300_000);
    if (event === "stop") gate.invalidate();
    if (event === "new turn") gate.newUserTurn();
    if (event === "tool cancellation") call.abort();
    resolveAnswer([["Retry just this once"]]);
    await expect(attempt).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("fails closed without nagging, but requires fresh consent after new input", async () => {
    const gate = new DelegationRetryGate();
    const ask = vi.fn().mockRejectedValueOnce(new Error(raw)).mockResolvedValueOnce([["Retry just this once"]]);
    const input = { sessionId: "s", toolCallId: "first", chain: chain(), ask };
    expect(await gate.approve(input)).toBe(false);
    expect(await gate.approve({ ...input, toolCallId: "second" })).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    gate.newUserTurn();
    expect(await gate.approve({ ...input, toolCallId: "third" })).toBe(true);
    expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({ toolCallId: "third", sessionId: "s" }), expect.any(AbortSignal));
  });
});
