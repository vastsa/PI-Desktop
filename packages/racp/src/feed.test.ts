import { RacpClient, createRacpFeed, type RacpFeed, type RacpFeedOptions } from "@pi-desktop/racp-client";
import type { RacpEventEnvelope, RacpSessionSnapshot } from "@pi-desktop/shared";
import { describe, expect, it } from "vitest";

import { OWNER_TOKEN, flush, harness, type Harness } from "./test-harness.js";

/** A client wired the way an app wires it, over the real server and Agent Host. */
async function app(h: Harness, hooks: Partial<RacpFeedOptions> = {}, reconnect = true) {
  const events: RacpEventEnvelope[] = [];
  const snapshots: RacpSessionSnapshot[] = [];
  const errors: unknown[] = [];
  let hostResyncs = 0;
  let feed!: RacpFeed;
  const connection = await h.connect(OWNER_TOKEN, {
    ...(reconnect ? { reconnect: { enabled: true, baseDelayMs: 1 } } : {}),
    onEvent: (envelope) => feed.handle(envelope),
    onSubscriptionClosed: (notice) => feed.closed(notice),
    onReconnected: () => feed.reconnected(),
  });
  feed = createRacpFeed({
    client: connection.client,
    onEvent: (event) => events.push(event),
    onSnapshot: (snapshot) => snapshots.push(snapshot),
    onHostResync: () => { hostResyncs += 1; },
    onError: (error) => errors.push(error),
    ...hooks,
  });
  return { ...connection, feed, events, snapshots, errors, hostResyncs: () => hostResyncs };
}

/** Each change is one durable event on both the Host and the session stream. */
const emit = (h: Harness, count = 1) => {
  for (let index = 0; index < count; index += 1) h.host.publishSessionChange("session.changed", h.sessions.get("s1")!);
};
const sequences = (events: RacpEventEnvelope[]) => events.filter((event) => event.scope === "session").map((event) => event.sequence);

describe("RACP feed", () => {
  it("replays what was missed after a dropped connection, once and in order", async () => {
    const h = await harness();
    const a = await app(h);
    await a.feed.watch("s1");
    expect(a.snapshots).toHaveLength(1);
    emit(h, 2);
    await flush();
    a.link().drop();
    emit(h, 3);
    await flush();
    await flush();
    emit(h, 1);
    await flush();
    expect(a.client.state).toBe("connected");
    expect(sequences(a.events)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(a.snapshots).toHaveLength(1);
    expect(a.errors).toEqual([]);
  });

  it("resumes a new launch from saved cursors and falls back to a snapshot for a new epoch", async () => {
    const h = await harness();
    const first = await app(h);
    await first.feed.watchHost();
    await first.feed.watch("s1");
    emit(h, 2);
    await flush();
    const saved = first.feed.cursors();
    await first.feed.dispose();
    await first.client.close();
    emit(h, 2);
    const next = await app(h);
    await next.feed.watchHost(saved.host);
    await next.feed.watch("s1", saved.sessions.s1);
    await flush();
    expect(next.snapshots).toEqual([]);
    expect(next.hostResyncs()).toBe(0);
    expect(sequences(next.events)).toEqual([3, 4]);
    expect(next.events.filter((event) => event.scope === "host")).toHaveLength(2);

    const stale = await app(h);
    await stale.feed.watch("s1", { epoch: "ep_restarted", sequence: 9 });
    await stale.feed.watchHost({ epoch: "ep_restarted", sequence: 9 });
    expect(stale.snapshots).toHaveLength(1);
    expect(stale.hostResyncs()).toBe(1);
  });

  it("acknowledges by itself, so a long session is never closed as too slow", async () => {
    const h = await harness();
    const a = await app(h);
    await a.feed.watch("s1");
    for (let round = 0; round < 25; round += 1) {
      emit(h, 100);
      await flush();
    }
    expect(sequences(a.events)).toHaveLength(2_500);
    expect(a.snapshots).toHaveLength(1);
    expect(a.errors).toEqual([]);
  });

  it("falls back to a snapshot when it missed more than one subscriber may hold", async () => {
    const h = await harness({ limits: { replayWindowEvents: 5_000 } });
    const a = await app(h);
    await a.feed.watch("s1");
    a.client.suspend();
    await flush();
    emit(h, 1_500);
    a.client.resume();
    await flush();
    await flush();
    emit(h, 1);
    await flush();
    expect(a.errors).toEqual([]);
    expect(a.snapshots).toHaveLength(2);
    expect(sequences(a.events)).toEqual([1_501]);
  });

  it("releases the socket in the background and catches up on return", async () => {
    const h = await harness();
    const a = await app(h);
    await a.feed.watch("s1");
    a.client.suspend();
    await flush();
    expect(h.server.connectionCount()).toBe(0);
    expect(a.client.state).toBe("reconnecting");
    await expect(a.client.request("connection/ping")).rejects.toMatchObject({ code: "HOST_DISCONNECTED" });
    emit(h, 2);
    a.client.resume();
    await flush();
    await flush();
    expect(a.client.state).toBe("connected");
    expect(sequences(a.events)).toEqual([1, 2]);
  });
});

it("types catalog calls and reports what a Host supports", async () => {
  const h = await harness();
  const { client } = await h.connect(OWNER_TOKEN);
  const { sessions } = await client.call("session/list", {});
  expect(sessions[0]?.id).toBe("s1");
  expect(client.supports("session/rename")).toBe(true);
  expect(client.supports("terminal/open")).toBe(false);
  expect(new RacpClient({ transport: async () => { throw new Error("unused"); }, client: { name: "t", version: "1" } }).supports("session/list")).toBe(false);
});
