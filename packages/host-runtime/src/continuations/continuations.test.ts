import { expect, it, vi } from "vitest";
import { createAsyncContinuationServices } from "./subagent-continuations.js";
import { deliverContinuation } from "./delivery.js";

it("separates sources and refuses to infer completion across generations", async () => {
  const host = { call: vi.fn().mockResolvedValue({ pending: [
    { sessionId: "s", sourceTurnId: "a" }, { sessionId: "other", sourceTurnId: "x" },
  ] }) };
  const sidecar = { call: vi.fn().mockResolvedValue({ pendingTurnIds: ["b"], hasActiveOrPending: true }) };
  let current = sidecar;
  const services = createAsyncContinuationServices({
    getHost: () => host, getSidecar: () => current, start: vi.fn(), log: vi.fn(),
    isQuitting: () => false, onCircuitBreakerTripped: vi.fn(), onSessionDrained: vi.fn(),
  });
  try {
    expect(await services.pendingSources("s")).toEqual({ bash: new Set(["a"]), delegates: new Set(["b"]) });
    const read = services.pendingSources("s");
    current = { ...sidecar };
    await expect(read).rejects.toThrow("Incomplete");
    sidecar.call.mockResolvedValue({ pendingTurnIds: [], hasActiveOrPending: true });
    await expect(services.pendingSources("s")).rejects.toThrow("Incomplete");
  } finally { services.dispose(); }
});

it("never emits a result after failed persistence or claims from a replaced host", async () => {
  const host = { call: vi.fn().mockResolvedValueOnce({ job: { id: "job" } }).mockRejectedValue(new Error("write failed")) };
  const emit = vi.fn();
  const run = (source: object) => deliverContinuation({ id: "job", host: source }, "s", "t", host, {}, () => true, emit);
  await expect(run({})).rejects.toThrow("expired");
  expect(host.call).not.toHaveBeenCalled();
  await expect(run(host)).rejects.toThrow("write failed");
  expect(emit).not.toHaveBeenCalled();
});
