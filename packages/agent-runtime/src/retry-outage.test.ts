import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RetryOutage, retryDiagnostics, type RetryWaitActivity } from "./retry-outage.js";
import { networkRestored, retryTiming, waitForRetry } from "./retry-wait.js";

const owner = { kind: "session", sessionId: "s", turnId: "turn", providerId: "relay", modelId: "model", infinite: true } as const;
const failure = { error: { code: "NETWORK_ERROR", message: "private provider text", retriable: true }, phase: "request", attempt: 1 } as const;
const records: unknown[] = [];
const record = (entry: unknown) => { records.push(entry); };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  records.length = 0;
  retryDiagnostics.subscribe(record);
});
afterEach(() => {
  retryDiagnostics.unsubscribe(record);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("survives a full day of mixed failures and resets after a completed response", async () => {
  const start = Date.now();
  const waits: RetryWaitActivity[] = [];
  const outage = new RetryOutage(() => owner, activity => waits.push(activity));
  let attempt = 0;
  while (Date.now() - start < 86_400_000) {
    const elapsed = Date.now() - start;
    const pending = outage.wait({ ...failure, phase: ++attempt % 2 ? "request" : "stream" });
    const expected = elapsed >= 900_000 ? 60_000 : elapsed >= 300_000 ? 30_000 : elapsed >= 60_000 ? 15_000
      : [1000, 2000, 4000][attempt - 1] ?? 8000;
    expect(waits.at(-1)).toMatchObject({ attempt, retryDelayMs: expected, outageSince: start, infinite: true });
    await vi.advanceTimersByTimeAsync(expected);
    await pending;
  }
  expect(attempt).toBeGreaterThan(1440);
  outage.succeeded();
  expect(records.at(-1)).toMatchObject({ event: "succeeded", attempt });
  const resumed = outage.wait(failure);
  expect(waits.at(-1)).toMatchObject({ attempt: 1, outageSince: Date.now(), retryDelayMs: 1000 });
  await vi.advanceTimersByTimeAsync(1000);
  await resumed;
  outage.succeeded();
  expect(vi.getTimerCount()).toBe(0);
});

it("respects server deadlines and ignores expired, malformed or overflowing hints", () => {
  const now = Date.now();
  const delay = (headers: Record<string, string>) => retryTiming({ headers, now, infinite: true,
    rateLimited: false, attempt: 44, elapsedMs: 900_000 }).delayMs;
  expect(delay({ "retry-after-ms": "120001", "retry-after": "40" })).toBe(120001);
  expect(delay({ "RETRY-AFTER": new Date(now + 120_000).toUTCString() })).toBe(120_000);
  expect(delay({ "retry-after-ms": "-1", "retry-after": "121" })).toBe(121_000);
  for (const value of ["", "5", "120 seconds", "1e12", "-1000", "9".repeat(99), new Date(0).toUTCString()]) {
    expect(delay({ "retry-after": value })).toBe(60_000);
  }
  expect(retryTiming({ headers: { "retry-after": "120" }, now, infinite: false,
    rateLimited: true, attempt: 3, elapsedMs: 0 }).delayMs).toBe(120_000);
});

it("does not overflow Node timers for a long valid Retry-After", async () => {
  const done = vi.fn();
  const long = 2_147_483_648;
  const wait = waitForRetry({ delayMs: long, serverMs: long, wakeOnNetwork: true, onWake: vi.fn() }).then(done);
  networkRestored("online");
  await vi.advanceTimersByTimeAsync(long - 1);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await wait;
});

it("spreads ten waiters, leaves a live request alone and settles once across resume, timer and Stop", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const started = Date.now();
  const dispatch: number[] = [];
  const controls = Array.from({ length: 10 }, () => new AbortController());
  const waits = controls.map(({ signal }) => waitForRetry({
    delayMs: 60_000, serverMs: 0, wakeOnNetwork: true, signal, onWake: vi.fn(),
  }).then(() => dispatch.push(Date.now() - started), e => { expect(e.name).toBe("AbortError"); }));
  networkRestored("resume");
  networkRestored("online");
  controls[9].abort();
  await vi.advanceTimersByTimeAsync(5000);
  await Promise.all(waits);
  expect(dispatch).toEqual([250, 750, 1250, 1750, 2250, 2750, 3250, 3750, 4250]);
  networkRestored("resume");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(dispatch).toHaveLength(9);
  expect(vi.getTimerCount()).toBe(0);
});

it("never advances a rate limit and preserves the latest failure when Stop wins", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const stop = new AbortController();
  const outage = new RetryOutage(() => owner);
  outage.beginAttempt(5);
  outage.capture({ status: 429 }, 1024);
  const pending = outage.wait({ ...failure, error: { ...failure.error, code: "PROVIDER_RATE_LIMITED" },
    headers: { "retry-after": "120" }, signal: stop.signal });
  networkRestored("online");
  await vi.advanceTimersByTimeAsync(119_999);
  stop.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  outage.stopped("disposed");
  expect(records).toMatchObject([{ event: "started" }, { event: "attempt", serverMs: 120000 }, {
    event: "stopped", reason: "cancelled", providerStatus: 429, code: "PROVIDER_RATE_LIMITED",
    attempt: 1, elapsedMs: 119999, requestMessages: 5, requestBytes: 1024,
  }]);
  expect(JSON.stringify(records)).not.toContain("private provider text");
  expect(vi.getTimerCount()).toBe(0);
});

it("preserves the server floor even when a network hint shortens the local wait", async () => {
  const wake = vi.fn();
  const done = vi.fn();
  const wait = waitForRetry({ delayMs: 60000, serverMs: 30000, wakeOnNetwork: true, onWake: wake }).then(done);
  networkRestored("online");
  expect(wake).toHaveBeenCalledWith("online", 30000);
  await vi.advanceTimersByTimeAsync(29999);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await wait;
  expect(done).toHaveBeenCalledTimes(1);
});

it("re-arms an overdue network timer after sleep instead of waiting out its old monotonic delay", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const wake = vi.fn();
  const done = vi.fn();
  const pending = waitForRetry({ delayMs: 60_000, serverMs: 0, wakeOnNetwork: true, onWake: wake }).then(done);
  vi.setSystemTime(Date.now() + 3_600_000);
  networkRestored("resume");
  networkRestored("online");
  expect(wake).toHaveBeenCalledWith("resume", 2500);
  await vi.advanceTimersByTimeAsync(2500);
  await pending;
  expect(done).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
