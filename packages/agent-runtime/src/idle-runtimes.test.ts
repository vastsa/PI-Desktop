import { describe, expect, it } from "vitest";
import { IDLE_RUNTIME_TTL_MS, IdleRuntimes } from "./idle-runtimes.js";

class FakeRuntime {
  running = false;
  disposals: Array<{ keepProviderState: true }> = [];
  getStatus() {
    return { isRunning: this.running };
  }
  async dispose(options: { keepProviderState: true }) {
    this.disposals.push(options);
  }
}

function harness(pinned = new Set<string>()) {
  let now = 0;
  const runtimes = new Map<string, FakeRuntime>();
  const logs: string[] = [];
  const idle = new IdleRuntimes(runtimes, {
    isPinned: (sessionId) => pinned.has(sessionId),
    now: () => now,
    log: (message) => logs.push(message),
  });
  const open = async (sessionId: string) => {
    const runtime = new FakeRuntime();
    await idle.during(sessionId, async () => runtimes.set(sessionId, runtime));
    return runtime;
  };
  return { idle, runtimes, logs, open, advance: (ms: number) => { now += ms; } };
}

const MINUTE = 60_000;

describe("idle runtime release", () => {
  it("releases a session once it has been idle for the TTL, keeping provider state", async () => {
    const h = harness();
    const runtime = await h.open("s1");
    h.advance(IDLE_RUNTIME_TTL_MS - MINUTE);
    expect(await h.idle.release()).toEqual([]);
    h.advance(MINUTE);
    expect(await h.idle.release()).toEqual(["s1"]);
    expect(h.runtimes.has("s1")).toBe(false);
    expect(runtime.disposals).toEqual([{ keepProviderState: true }]);
    expect(h.logs).toEqual(["[runtime] released idle s1 after 1800s; it rebuilds from its transcript on next use"]);
  });

  it("never releases a running turn, and counts idleness from when it stopped", async () => {
    const h = harness();
    const runtime = await h.open("s1");
    runtime.running = true;
    h.advance(IDLE_RUNTIME_TTL_MS * 3);
    expect(await h.idle.release()).toEqual([]);
    runtime.running = false;
    h.advance(IDLE_RUNTIME_TTL_MS - MINUTE);
    expect(await h.idle.release()).toEqual([]);
    h.advance(MINUTE);
    expect(await h.idle.release()).toEqual(["s1"]);
  });

  it("keeps a session while a request for it is in flight", async () => {
    const h = harness();
    await h.open("s1");
    let finish!: () => void;
    const request = h.idle.during("s1", () => new Promise<void>((resolve) => { finish = resolve; }));
    h.advance(IDLE_RUNTIME_TTL_MS * 2);
    expect(await h.idle.release(0)).toEqual([]);
    finish();
    await request;
    h.advance(IDLE_RUNTIME_TTL_MS - 1);
    expect(await h.idle.release()).toEqual([]);
    expect(await h.idle.release(0)).toEqual(["s1"]);
  });

  it("keeps pinned sessions", async () => {
    const h = harness(new Set(["foreground"]));
    await h.open("foreground");
    await h.open("other");
    h.advance(IDLE_RUNTIME_TTL_MS);
    expect(await h.idle.release()).toEqual(["other"]);
    expect([...h.runtimes.keys()]).toEqual(["foreground"]);
  });

  it("keeps every session used within the TTL, however many there are", async () => {
    const h = harness();
    for (let index = 0; index < 20; index++) {
      await h.open(`s${index}`);
      h.advance(MINUTE);
    }
    h.advance(IDLE_RUNTIME_TTL_MS - 20 * MINUTE);
    expect(await h.idle.release()).toEqual(["s0"]);
    expect(h.runtimes.size).toBe(19);
  });

  it("skips a session that was used while earlier releases were finishing", async () => {
    const h = harness();
    const first = await h.open("s1");
    await h.open("s2");
    h.advance(IDLE_RUNTIME_TTL_MS);
    let reuse!: Promise<unknown>;
    first.dispose = async (options) => {
      first.disposals.push(options);
      reuse = h.idle.during("s2", async () => undefined);
    };
    expect(await h.idle.release()).toEqual(["s1"]);
    await reuse;
    expect(h.runtimes.has("s2")).toBe(true);
  });

  it("a failed release is logged and the session is still dropped", async () => {
    const h = harness();
    const runtime = await h.open("s1");
    runtime.dispose = async () => { throw new Error("extension close failed"); };
    expect(await h.idle.release(0)).toEqual(["s1"]);
    expect(h.runtimes.has("s1")).toBe(false);
    expect(h.logs.at(-1)).toBe("[runtime] releasing s1 failed: extension close failed");
  });
});

describe("explicit session disposal", () => {
  it("joins a late retry, blocks the idle sweep and never removes a replacement", async () => {
    const h = harness();
    const original = await h.open("same");
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const calls: Array<FakeRuntime | undefined> = [];
    const dispose = (runtime?: FakeRuntime) => { calls.push(runtime); return pending; };
    const first = h.idle.disposeSession("same", dispose);
    const retry = h.idle.disposeSession("same", dispose);
    expect(h.idle.isDisposing("same")).toBe(true);
    expect(h.idle.isDisposing("other")).toBe(false);
    expect(await h.idle.release(0)).toEqual([]);
    expect(calls).toEqual([original]);
    const replacement = await h.open("same");
    finish();
    await Promise.all([first, retry]);
    expect(h.idle.isDisposing("same")).toBe(false);
    expect(h.runtimes.get("same")).toBe(replacement);
  });

  it("drops a failed runtime and permits a retry to finish provider cleanup", async () => {
    const h = harness();
    await h.open("same");
    await expect(h.idle.disposeSession("same", async () => { throw new Error("dispose failed"); }))
      .rejects.toThrow("dispose failed");
    expect(h.runtimes.has("same")).toBe(false);
    await h.idle.disposeSession("same", async runtime => { expect(runtime).toBeUndefined(); });
  });
});
