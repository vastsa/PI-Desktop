import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginAgentRetryFetch } from "./plugin-agent-retry.js";

const endpoint = "https://provider.example/v1/chat/completions";
const payload = { method: "POST", body: '{"stream":true}' };

function setup(base = vi.fn<typeof fetch>(), signal = new AbortController().signal) {
  const beforeRetry = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const onRetry = vi.fn<() => void>();
  const onFailure = vi.fn<(status: number) => void>();
  return { request: pluginAgentRetryFetch(base, signal, beforeRetry, onRetry, onFailure),
    base, beforeRetry, onRetry, onFailure };
}

function connectionError(code: string) {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("Connection failed"), { code }) });
}

function fakeTime() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.spyOn(Math, "random").mockReturnValue(0);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("plugin agent model fetch retry", () => {
  it.each(["insufficient_quota", "Insufficient Balance", "credit balance is too low", "Arrearage", 1308])(
    "returns terminal quota responses intact without retrying (%s)", async code => {
      const { request, base, beforeRetry } = setup();
      const detail = JSON.stringify({ error: { code, message: "private" } });
      const response = new Response(detail, { status: 429 });
      base.mockResolvedValueOnce(response).mockResolvedValue(new Response("unexpected"));
      expect(await request(endpoint, payload)).toBe(response);
      expect(await response.text()).toBe(detail);
      expect(beforeRetry).not.toHaveBeenCalled();
      expect(base).toHaveBeenCalledOnce();
    },
  );

  it("returns a long Retry-After rather than waiting out the run deadline", async () => {
    fakeTime();
    const { request, base, beforeRetry } = setup();
    const response = new Response(null, { status: 429, headers: { "retry-after": "31" } });
    base.mockResolvedValueOnce(response).mockResolvedValue(new Response("unexpected"));
    const result = request(endpoint, payload);
    await vi.advanceTimersByTimeAsync(32000);
    expect(await result).toBe(response);
    expect(beforeRetry).not.toHaveBeenCalled();
  });

  it("does not retry an oversized or stalled 429 body and preserves the original stream", async () => {
    fakeTime();
    const { request, base, onRetry } = setup();
    const large = "x".repeat(16 * 1024 + 1);
    const oversized = new Response(large, { status: 429 });
    const stalled = new Response(new ReadableStream(), { status: 429 });
    base.mockResolvedValueOnce(oversized).mockResolvedValueOnce(stalled);
    expect(await request(endpoint, payload)).toBe(oversized);
    expect(await oversized.text()).toBe(large);
    const result = request(endpoint, payload);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(stalled);
    expect(stalled.bodyUsed).toBe(false);
    await stalled.body?.cancel();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("honors Retry-After seconds when longer than the initial backoff", async () => {
    fakeTime();
    const { request, base } = setup();
    base.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "3" } }))
      .mockResolvedValueOnce(new Response("ready"));
    const result = request(endpoint, payload);
    await vi.advanceTimersByTimeAsync(2999);
    expect(base).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await result).text()).toBe("ready");
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("keeps the existing global transport and caps the schedule at two retries across error types", async () => {
    fakeTime();
    vi.mocked(Math.random).mockReturnValue(0.5);
    const terminal = new Response("final error", { status: 429 });
    const base = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(connectionError("EAI_AGAIN"))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(terminal);
    const beforeRetry = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const onRetry = vi.fn<() => void>();
    const onFailure = vi.fn<(status: number) => void>();
    const request = pluginAgentRetryFetch(undefined, new AbortController().signal, beforeRetry, onRetry, onFailure);
    // Resolve the active global fetch at dispatch, just as the adapter does.
    vi.stubGlobal("fetch", base);
    const result = request(endpoint, payload);
    await vi.advanceTimersByTimeAsync(1000);
    expect(base).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(base).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1900);
    expect(base).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(await result).toBe(terminal);
    expect(await terminal.text()).toBe("final error");
    expect(base).toHaveBeenCalledTimes(3);
    expect(beforeRetry).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onFailure.mock.calls).toEqual([[429]]);
  });

  it("replays a snapshot of compressed bytes, preserving request headers and route options", async () => {
    fakeTime();
    const { request, base, onFailure } = setup();
    base.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "1.5" } }));
    const terminal = new Response("unavailable", { status: 503 });
    base.mockResolvedValueOnce(terminal);
    const body = Uint8Array.of(23, 14, 52, 1).subarray(1, 3);
    const init = { method: "POST", body, headers: new Headers({ "content-encoding": "zstd" }), dispatcher: {} };
    const result = request(endpoint, init);
    body.fill(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(terminal);
    expect(base).toHaveBeenCalledTimes(2);
    for (const [, sent] of base.mock.calls) {
      expect(sent?.body).toEqual(Uint8Array.of(14, 52));
      expect(sent?.headers).toBe(init.headers);
      expect(sent).toMatchObject({ dispatcher: init.dispatcher });
    }
    expect(onFailure.mock.calls).toEqual([[503]]);
  });

  it("honors an HTTP date and cancels the discarded response body", async () => {
    fakeTime();
    const { request, base } = setup();
    const limited = new Response("busy", {
      status: 429, headers: { "retry-after": "Thu, 01 Jan 2026 00:00:05 GMT" },
    });
    base.mockResolvedValueOnce(limited).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const result = request(endpoint, payload);
    await vi.advanceTimersByTimeAsync(4999);
    expect(base).toHaveBeenCalledOnce();
    expect(limited.bodyUsed).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).status).toBe(204);
  });

  it.each([401, 403, 502, 503, 504])("does not replay HTTP %s even with Retry-After", async status => {
    const { request, base, beforeRetry, onFailure } = setup();
    const response = new Response("error", { status, headers: { "retry-after": "2" } });
    base.mockResolvedValue(response);
    expect(await request(endpoint, payload)).toBe(response);
    expect(base).toHaveBeenCalledOnce();
    expect(beforeRetry).not.toHaveBeenCalled();
    expect(onFailure.mock.calls).toEqual([[status]]);
  });

  it.each(["ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET", "CERT_HAS_EXPIRED"])(
    "does not replay unproven delivery or authentication failures (%s)", async code => {
      const { request, base, onFailure } = setup();
      const error = connectionError(code);
      base.mockRejectedValue(error);
      await expect(request(endpoint, payload)).rejects.toBe(error);
      expect(base).toHaveBeenCalledOnce();
      expect(onFailure.mock.calls).toEqual([[0]]);
    },
  );

  it("does not replay a streamed request or an unsafe Retry-After timer", async () => {
    const { request, base, onFailure } = setup();
    const response = new Response(null, { status: 429 });
    base.mockResolvedValueOnce(response);
    const streamedRequest = new Request(endpoint, payload);
    expect(await request(streamedRequest)).toBe(response);
    const hugeDelay = new Response(null, { status: 429, headers: { "retry-after": "9999999999999" } });
    base.mockResolvedValueOnce(hugeDelay);
    expect(await request(endpoint, payload)).toBe(hugeDelay);
    expect(base).toHaveBeenCalledTimes(2);
    expect(onFailure.mock.calls).toEqual([[429], [429]]);
  });

  it("does not replay a streaming 429 response", async () => {
    const { request, base, onFailure } = setup();
    const response = new Response("data: fixture\n\n", {
      status: 429, headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
    base.mockResolvedValue(response);
    expect(await request(endpoint, payload)).toBe(response);
    expect(await response.text()).toBe("data: fixture\n\n");
    expect(base).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls).toEqual([[429]]);
  });

  it("does not replay a stream failure after the response has been returned", async () => {
    const { request, base, onRetry, onFailure } = setup();
    const error = connectionError("ECONNREFUSED");
    const response = new Response(new ReadableStream({ start: controller => controller.error(error) }), {
      headers: { "content-type": "text/event-stream" },
    });
    base.mockResolvedValue(response);
    expect(await request(endpoint, payload)).toBe(response);
    await expect(response.text()).rejects.toBe(error);
    expect(base).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("preserves per-request cancellation during backoff", async () => {
    fakeTime();
    const { request, base, beforeRetry, onRetry, onFailure } = setup();
    const controller = new AbortController();
    base.mockResolvedValue(new Response(null, { status: 429 }));
    const result = expect(request(endpoint, { ...payload, signal: controller.signal })).rejects.toBe("provider canceled");
    await vi.advanceTimersByTimeAsync(0);
    controller.abort("provider canceled");
    await result;
    await vi.advanceTimersByTimeAsync(3000);
    expect(base).toHaveBeenCalledOnce();
    expect(beforeRetry).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("does not dispatch on revoked permission", async () => {
    fakeTime();
    const { request, base, beforeRetry, onRetry, onFailure } = setup();
    const denied = Object.assign(new Error("Revoked"), { code: "DENIED" });
    beforeRetry.mockRejectedValue(denied);
    base.mockResolvedValue(new Response(null, { status: 429 }));
    const result = expect(request(endpoint, payload)).rejects.toBe(denied);
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(base).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("lets the total run timeout interrupt a pending permission check", async () => {
    fakeTime();
    const controller = new AbortController();
    const { request, base, beforeRetry, onRetry, onFailure } = setup(vi.fn<typeof fetch>(), controller.signal);
    let authorize!: () => void;
    beforeRetry.mockReturnValue(new Promise<void>(resolve => { authorize = resolve; }));
    base.mockRejectedValue(connectionError("ECONNREFUSED"));
    const result = expect(request(endpoint, payload)).rejects.toBe("timeout");
    await vi.advanceTimersByTimeAsync(1000);
    expect(beforeRetry).toHaveBeenCalledOnce();
    controller.abort("timeout");
    await result;
    authorize();
    await vi.advanceTimersByTimeAsync(3000);
    expect(base).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("does not replay after an HTTP redirect was sent and the next address refused the connection", async () => {
    const unused = createServer();
    await new Promise<void>(resolve => unused.listen(0, "127.0.0.1", resolve));
    const closedAddress = unused.address();
    if (!closedAddress || typeof closedAddress === "string") throw new Error("Missing closed listener");
    await new Promise<void>(resolve => unused.close(() => resolve()));
    const received = vi.fn();
    const server = createServer((req, res) => {
      received(req.method);
      res.writeHead(307, { location: `http://127.0.0.1:${closedAddress.port}/` });
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing listener");
      const beforeRetry = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const onFailure = vi.fn<(status: number) => void>();
      const request = pluginAgentRetryFetch(undefined, new AbortController().signal, beforeRetry, vi.fn(), onFailure);
      await expect(request(`http://127.0.0.1:${address.port}/`, payload))
        .rejects.toMatchObject({ cause: { code: "ECONNREFUSED" } });
      expect(received.mock.calls).toEqual([["POST"]]);
      expect(beforeRetry).not.toHaveBeenCalled();
      expect(onFailure.mock.calls).toEqual([[0]]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
