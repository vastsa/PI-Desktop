import { describe, expect, it, vi } from "vitest";
import { TRUSTED_BACKGROUND_CONTINUATION, type TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
import { createHeadlessRequests } from "./headless-requests.js";

function fixture() {
  const bash = new Set<string>();
  const delegates = new Set<string>();
  const read = vi.fn(async () => ({ bash, delegates }));
  const requests = createHeadlessRequests({ read, kick: vi.fn(), busy: () => false, log: vi.fn() });
  const bind = (id: string, publicTurnId = id, source?: string) => requests.bind("s", id, {
    publicTurnId, sessionId: "s", content: "", effectivePermissionMode: "ask",
    principal: { subject: "device", roles: ["controller"] },
    ...(source ? { [TRUSTED_BACKGROUND_CONTINUATION]: { id: "j", host: {}, sourceTurnId: source } } : {}),
  });
  const finish = (turnId: string, settled = true) =>
    requests.finish({ sessionId: "s", turnId, reason: "completed", settled });
  return { requests, read, bind, finish, bash, delegates };
}

describe("logical request settlement", () => {
  it("keeps a promoted public ID independent and closes waiting roots in reverse order", async () => {
    const { requests, bind, finish, bash, delegates } = fixture();
    bind("a");
    bash.add("a");
    const closing = finish("a");
    expect(requests.settling("s")).toBe(true);
    await closing;
    expect(requests.waiting("s")).toBe(true);
    bind("b", "promoted");
    delegates.add("b");
    await finish("b");
    expect(requests.snapshot("s", "promoted")?.status).toBe("waiting_background");
    delegates.clear();
    bind("b2", "b2", "b");
    await finish("b2");
    expect(requests.snapshot("s", "promoted")?.status).toBe("completed");
    expect(requests.snapshot("s", "a")?.status).toBe("waiting_background");
    expect(requests.waiting("s")).toBe(true);
    bash.clear();
    bind("a2", "a2", "a");
    await finish("a2");
    expect(requests.snapshot("s", "a")?.status).toBe("completed");
    expect(requests.waiting("s")).toBe(false);
    expect(() => bind("replay", "replay", "a")).toThrow();
    requests.dispose();
  });

  it("rejects unrelated, mixed and unverified authority and preserves the original principal", async () => {
    const { requests, bind, finish, bash } = fixture();
    bind("a");
    bash.add("a");
    await finish("a");
    const origin = { host: {}, id: "job", sourceTurnId: "a" };
    expect(requests.principal("s", origin)).toEqual({ subject: "device", roles: ["controller"] });
    expect(() => requests.principal("other", origin)).toThrow();
    expect(() => requests.principal("s", {
      kind: "subagent", deliveries: [{ originTurnId: "a" }, { originTurnId: "b" }],
    } as TrustedBackgroundContinuation)).toThrow();
    requests.lost("sidecar");
    expect(requests.snapshot("s", "a")?.status).toBe("waiting_background");
    requests.lost("host");
    expect(requests.snapshot("s", "a")).toMatchObject({ status: "interrupted", errorCode: "HOST_CORE_LOST" });
    expect(() => requests.principal("s", origin)).toThrow();
    requests.dispose();
  });

  it("does not promote failed persistence or a lost delegate to success", async () => {
    const { requests, bind, finish, delegates } = fixture();
    bind("a");
    await finish("a", false);
    expect(requests.snapshot("s", "a")?.status).toBe("interrupted");
    bind("b");
    delegates.add("b");
    await finish("b");
    requests.lost("sidecar");
    expect(requests.snapshot("s", "b")?.status).toBe("interrupted");
    requests.dispose();
  });

  it.each([true, false])("holds Bash through slow sidecar recovery, fatal=%s", async fatal => {
    vi.useFakeTimers();
    const { requests, bind, finish, bash, read } = fixture();
    try {
      bind("a");
      bash.add("a");
      await finish("a");
      read.mockRejectedValue(new Error("sidecar offline"));
      requests.lost("sidecar");
      await vi.advanceTimersByTimeAsync(8000);
      expect(requests.waiting("s")).toBe(true);
      expect(requests.snapshot("s", "a")?.status).toBe("waiting_background");
      if (fatal) {
        requests.lost("sidecar", true);
        expect(requests.snapshot("s", "a")?.status).toBe("interrupted");
      } else {
        read.mockResolvedValue({ bash, delegates: new Set() });
        requests.sidecarReady();
        await requests.reconcile("s");
        expect(requests.waiting("s")).toBe(true);
        bind("b", "b", "a");
        bash.clear();
        await finish("b");
        expect(requests.snapshot("s", "a")?.status).toBe("completed");
      }
      await vi.advanceTimersByTimeAsync(6000);
      expect(requests.waiting("s")).toBe(false);
    } finally { requests.dispose(); vi.useRealTimers(); }
  });

  it("bounds snapshot failures and clears the queue fence without announcing success", async () => {
    vi.useFakeTimers();
    const { requests, read, bind, finish } = fixture();
    try {
      read.mockRejectedValue(new Error("offline"));
      bind("a");
      const pending = finish("a");
      await vi.runAllTimersAsync();
      await pending;
      expect(requests.snapshot("s", "a")).toMatchObject({ status: "interrupted", errorCode: "BACKGROUND_SNAPSHOT_UNAVAILABLE" });
      expect(requests.settling("s")).toBe(false);
    } finally { requests.dispose(); vi.useRealTimers(); }
  });
});
