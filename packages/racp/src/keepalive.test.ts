import { EventEmitter } from "node:events";

import { RacpClient, createRacpFeed, type ClientTransportFactory, type RacpClientState, type RacpFeed } from "@pi-desktop/racp-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { MemoryLink, OWNER_TOKEN, flush, harness } from "./test-harness.js";
import { watchHeartbeat } from "./ws-binding.js";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] }); });
afterEach(() => { vi.useRealTimers(); });

/** A client over the real server whose link can go silent without closing. */
async function connected(options: Partial<ConstructorParameters<typeof RacpClient>[0]> = {}) {
  const h = await harness();
  const states: RacpClientState[] = [];
  let silent = false;
  let reachable = true;
  const transport: ClientTransportFactory = async () => {
    if (!reachable) throw Object.assign(new Error("unreachable"), { errorCode: "REMOTE_CONNECTION_FAILED" });
    const auth = await h.authenticator.authenticate({ authorization: `Bearer ${OWNER_TOKEN}`, urlHasToken: false, connectionId: "pending" });
    const link = new MemoryLink();
    h.links.push(link);
    h.server.accept(auth!, link.serverSide());
    const side = link.clientSide();
    let dead = false;
    return {
      ...side,
      send: (frame) => { dead ||= silent; if (dead) link.toServer.push(frame); else side.send(frame); },
    };
  };
  const client = new RacpClient({
    transport, client: { name: "test", version: "1" }, reconnect: { enabled: true },
    onStateChange: (state) => states.push(state), ...options,
  });
  const pings = (index = 0) => h.links[index]!.toServer.filter((frame) => frame.includes("connection/ping")).length;
  return { h, client, states, pings, silence: (value: boolean) => { silent = value; }, reach: (value: boolean) => { reachable = value; } };
}

describe("client keepalive", () => {
  it("replaces a connection that went silent without closing", async () => {
    const c = await connected();
    await c.client.connect();
    c.silence(true);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(c.client.state).toBe("connected");
    c.silence(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(c.client.state).toBe("connected");
    expect(c.states).toEqual(["connecting", "connected", "reconnecting", "connected"]);
    expect(c.h.links).toHaveLength(2);
    expect(c.h.server.connectionCount()).toBe(1);
    await c.client.close();
  });

  it("keeps a quiet healthy connection and stops asking once closed", async () => {
    const c = await connected();
    await c.client.connect();
    for (let step = 0; step < 60; step += 1) { await vi.advanceTimersByTimeAsync(5_000); await flush(); }
    expect(c.h.links).toHaveLength(1);
    expect(c.pings()).toBeGreaterThan(10);
    await c.client.close();
    const asked = c.pings();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.pings()).toBe(asked);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not ask while frames arrive", async () => {
    const c = await connected();
    await c.client.connect();
    for (let step = 0; step < 10; step += 1) {
      await vi.advanceTimersByTimeAsync(8_000);
      await c.client.request("session/list");
    }
    expect(c.pings()).toBe(0);
    await c.client.close();
  });

  it("asks again after the device slept through the deadline", async () => {
    const c = await connected();
    await c.client.connect();
    c.silence(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(c.pings()).toBe(1);
    vi.setSystemTime(Date.now() + 3_600_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(c.client.state).toBe("connected");
    expect(c.pings()).toBe(2);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(c.client.state).toBe("reconnecting");
    await c.client.close();
  });
});

describe("wake", () => {
  it("keeps a live connection, and drops a dead one within its short deadline despite repeated calls", async () => {
    const c = await connected();
    await c.client.connect();
    c.client.wake();
    await flush();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(c.h.links).toHaveLength(1);
    c.silence(true);
    c.client.wake();
    await vi.advanceTimersByTimeAsync(5_000);
    c.client.wake();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(c.client.state).toBe("reconnecting");
    await c.client.close();
  });

  it("skips the remaining backoff", async () => {
    const c = await connected({ reconnect: { enabled: true, baseDelayMs: 60_000, maxDelayMs: 60_000 } });
    await c.client.connect();
    c.h.links[0]!.drop();
    await flush();
    expect(c.client.state).toBe("reconnecting");
    c.client.wake();
    await flush();
    expect(c.client.state).toBe("connected");
    await c.client.close();
  });

  it("retries after a failed first connection and a spent budget, but not a refusal", async () => {
    const c = await connected({ reconnect: { enabled: true, maxAttempts: 1 } });
    c.reach(false);
    await expect(c.client.connect()).rejects.toMatchObject({ code: "REMOTE_CONNECTION_FAILED" });
    c.client.wake();
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(c.client.state).toBe("error");
    c.reach(true);
    c.client.wake();
    await flush();
    expect(c.client.state).toBe("connected");
    await c.client.close();
    c.client.wake();
    expect(c.client.state).toBe("disconnected");

    const refused = await connected({ transport: async () => { throw Object.assign(new Error("no"), { errorCode: "REMOTE_AUTH_FAILED" }); } });
    await expect(refused.client.connect()).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    refused.client.wake();
    expect(refused.client.state).toBe("error");
  });
});

it("recovers the connection when a followed conversation can no longer be read", async () => {
  let feed!: RacpFeed;
  const errors: unknown[] = [];
  const c = await connected({ onReconnected: () => feed.reconnected(), onEvent: (event) => feed.handle(event) });
  feed = createRacpFeed({ client: c.client, onEvent: () => undefined, onSnapshot: () => undefined, onError: (_error, id) => errors.push(id) });
  await c.client.connect();
  await feed.watch("s1");
  await feed.watchHost();
  c.h.links[0]!.drop();
  await flush();
  // More than the Host can replay, so recovery needs a snapshot nobody can take.
  for (let index = 0; index < 60; index += 1) c.h.host.publishSessionChange("session.changed", c.h.sessions.get("s1")!);
  c.h.sessions.delete("s1");
  c.client.wake();
  await flush();
  await flush();
  expect(errors).toEqual(["s1"]);
  expect(c.client.state).toBe("connected");
  await c.client.close();
});

describe("Host heartbeat", () => {
  class Peer extends EventEmitter {
    readyState: number = WebSocket.OPEN;
    ping = vi.fn();
    terminate = vi.fn();
  }

  it("tolerates a late pong, counts any frame as life, and still drops a silent peer", () => {
    const peer = new Peer();
    watchHeartbeat(peer as unknown as WebSocket, 1_000);
    vi.advanceTimersByTime(2_500);
    peer.emit("message");
    vi.advanceTimersByTime(2_000);
    peer.emit("pong");
    vi.advanceTimersByTime(2_000);
    expect(peer.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(peer.terminate).toHaveBeenCalledOnce();
    peer.emit("close");
    expect(vi.getTimerCount()).toBe(0);
  });
});
