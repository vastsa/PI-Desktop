import { describe, expect, it, vi } from "vitest";
import type { AgentEventEnvelope, RacpEventEnvelope, RacpInitializeResult, RacpRole, RacpSessionSnapshot, RacpTurn, UiMessage } from "@pi-desktop/shared";

import { hashToken, newDeviceToken, newPairingToken } from "./auth.js";
import { RacpClient } from "@pi-desktop/racp-client";
import { IdempotencyLedger } from "./idempotency.js";
import { MemoryLink, OWNER_TOKEN, VIEWER_TOKEN, flush, harness } from "./test-harness.js";

function envelope(sessionId: string, turnId: string, event: AgentEventEnvelope["event"]): AgentEventEnvelope {
  return { sessionId, turnId, ts: Date.parse("2026-09-18T00:00:01.000Z"), event };
}

const context = (requestId: string, idempotencyKey?: string) => ({ requestId, ...(idempotencyKey ? { idempotencyKey } : {}) });

it("requires session mutation rights to select PTC and preserves the permission mode", async () => {
  const host = await harness();
  const owner = await host.connect(OWNER_TOKEN);
  const viewer = await host.connect(VIEWER_TOKEN);
  try {
    await expect(viewer.client.request("session/create", { mode: "ptc" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const { session } = await owner.client.request<{ session: { id: string } }>("session/create", { permissionMode: "ask" });
    const change = { sessionId: session.id, mode: "ptc" };
    await expect(viewer.client.request("session/configure", change)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await owner.client.request("session/configure", change)).toMatchObject({ session: { mode: "ptc", permissionMode: "ask" } });
  } finally {
    await owner.client.close();
    await viewer.client.close();
  }
});

it("routes scoped plugin reads only for owners and supported Hosts", async () => {
  const calls: unknown[] = [];
  const h = await harness({ operations: { workspacePluginFiles: { async read(input) {
    calls.push(input); return { kind: "text", content: "remote", size: 6, mtimeMs: 123 };
  } } } });
  const owner = await h.connect(OWNER_TOKEN);
  const viewer = await h.connect(VIEWER_TOKEN);
  const input = { path: "/repo", ref: "docs/a.md", operation: "preview", scope: ["docs/**"] };
  try {
    expect(owner.client.initialized?.capabilities.workspacePluginFiles).toBe(true);
    expect(await owner.client.request("workspace/pluginFiles", input)).toMatchObject({ content: "remote" });
    await expect(viewer.client.request("workspace/pluginFiles", input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    for (const params of [{ ...input, operation: "write" }, { ...input, scope: undefined }, { ...input, hostKey: "other" }]) {
      await expect(owner.client.request("workspace/pluginFiles", params)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect(calls).toEqual([input]);
  } finally { await owner.client.close(); await viewer.client.close(); }
  const old = await harness(); const connection = await old.connect(OWNER_TOKEN);
  try {
    expect(connection.client.initialized?.capabilities.workspacePluginFiles).toBe(false);
    await expect(connection.client.request("workspace/pluginFiles", input)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  } finally { await connection.client.close(); }
});

describe("RACP-WS handshake and authentication", () => {
  it("negotiates protocol, capabilities, limits, and the Host identity", async () => {
    const h = await harness();
    const { client } = await h.connect(OWNER_TOKEN);
    const init = client.initialized as RacpInitializeResult;
    expect(init.protocolVersion).toBe("1.1");
    expect(init.server.kind).toBe("aiuo-host");
    expect(init.server.hostId).toBe("host_test");
    expect(init.principal).toEqual({ subject: "dev_owner", roles: ["owner"] });
    expect(init.capabilities.remoteHostProfile).toBe(true);
    expect(init.capabilities.bindings).toEqual(["RACP-WS"]);
    expect(init.capabilities.terminal).toBe(false);
    expect(init.limits.maxQueuedTurnsPerSession).toBe(8);
    expect(init.policy.remoteMaxPermissionMode).toBe("ask");
    const ping = await client.request<{ ok: boolean }>("connection/ping");
    expect(ping.ok).toBe(true);
    await client.close();
    expect(h.server.connectionCount()).toBe(0);
  });

  it("refuses an unknown, revoked, or URL-carried credential before any RPC", async () => {
    const h = await harness();
    await expect(h.connect("pdt1.nonsense")).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    expect(await h.authenticator.authenticate({ authorization: `Bearer ${OWNER_TOKEN}`, urlHasToken: true, connectionId: "c" })).toBeNull();
    expect(await h.authenticator.authenticate({ authorization: `Basic ${OWNER_TOKEN}`, urlHasToken: false, connectionId: "c" })).toBeNull();
    await h.store.revokeDevice("dev_owner", "2026-09-18T00:00:00.000Z");
    await expect(h.connect(OWNER_TOKEN)).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
  });

  it("rejects a request before initialization and an unknown operation after it", async () => {
    const h = await harness();
    const { client } = await h.connect(OWNER_TOKEN);
    await expect(client.request("no/such")).rejects.toMatchObject({ code: "METHOD_NOT_FOUND" });
    await expect(client.request("host/list")).rejects.toMatchObject({ code: "METHOD_NOT_FOUND" });
    await expect(client.request("connection/initialize", {})).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("enforces roles from the catalog and the client limit", async () => {
    const h = await harness({ limits: { maxConnectedClients: 1 } });
    const viewer = await h.connect(VIEWER_TOKEN);
    await expect(viewer.client.request("turn/start", { sessionId: "s1", input: { text: "x" }, context: context("r1") })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(viewer.client.request("project/register", { path: "/x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const list = await viewer.client.request<{ sessions: unknown[] }>("session/list");
    expect(list.sessions).toHaveLength(1);
    await expect(h.connect(OWNER_TOKEN)).rejects.toMatchObject({ code: "REMOTE_CONNECTION_FAILED" });
  });

  it("keeps the first device connected while a second device pairs independently", async () => {
    const h = await harness();
    const pair = async (deviceLabel: string) => {
      const issued = await h.authenticator.issuePairingToken(60_000);
      const connection = await h.connect(issued.token);
      const device = await connection.client.request<{ deviceToken: string }>("connection/pair", { deviceLabel });
      await expect(h.connect(issued.token)).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
      return h.connect(device.deviceToken);
    };
    const first = await pair("laptop");
    const second = await pair("desktop");
    expect(first.client.initialized?.principal.subject).not.toBe(second.client.initialized?.principal.subject);
    for (const { client } of [first, second, first]) {
      await expect(client.request("session/list")).resolves.toMatchObject({ sessions: expect.any(Array) });
    }
  });

  it("exchanges a single-use pairing token for an owner device credential", async () => {
    const h = await harness();
    const issued = await h.authenticator.issuePairingToken(60_000);
    const pairing = await h.connect(issued.token);
    expect(pairing.client.initialized?.principal.roles).toEqual([]);
    await expect(pairing.client.request("session/list")).rejects.toMatchObject({ code: "FORBIDDEN" });
    const paired = await pairing.client.request<{ deviceId: string; deviceToken: string; roles: string[] }>("connection/pair", { deviceLabel: "my laptop" });
    expect(paired.roles).toEqual(["owner"]);
    expect(paired.deviceToken.startsWith("pdt1.")).toBe(true);
    // Second exchange on the same token is refused; the new device token works.
    await expect(pairing.client.request("connection/pair", {})).rejects.toMatchObject({ code: "PAIRING_FAILED" });
    await expect(h.connect(issued.token)).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    const device = await h.connect(paired.deviceToken);
    expect(device.client.initialized?.principal).toEqual({ subject: paired.deviceId, roles: ["owner"] });
    const stored = (await h.store.listDevices()).find((record) => record.deviceId === paired.deviceId);
    expect(stored?.tokenHash).toBe(hashToken(paired.deviceToken));
    expect(stored?.label).toBe("my laptop");
  });

  it("refuses an expired pairing token and a pairing call on a device connection", async () => {
    const h = await harness();
    const expired = newPairingToken();
    await h.store.savePairing({ tokenHash: hashToken(expired), expiresAt: "2000-01-01T00:00:00.000Z" });
    await expect(h.connect(expired)).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    const { client } = await h.connect(OWNER_TOKEN);
    await expect(client.request("connection/pair", {})).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("RACP-WS turns, events, and approvals", () => {
  it("runs a turn end to end: attach, subscribe, start, ordered durable events, completion", async () => {
    const h = await harness();
    const { client, events } = await h.connect(OWNER_TOKEN);
    const attach = await client.request<{ session: { id: string; status: string }; snapshot: RacpSessionSnapshot }>("session/attach", { sessionId: "s1" });
    expect(attach.session.status).toBe("idle");
    expect(attach.snapshot.cursor).toEqual({ epoch: expect.any(String), sequence: 0 });
    const sub = await client.request<{ subscriptionId: string; replayComplete: boolean }>("events/subscribe", { scope: "session", sessionId: "s1" });
    expect(sub.replayComplete).toBe(true);
    const started = await client.request<{ accepted: boolean; turn: RacpTurn }>("turn/start", {
      sessionId: "s1",
      input: { text: "hello", messageId: "6f1c1e2a-3b4d-4c5e-8f6a-7b8c9d0e1f2a" },
      context: context("r1", "k1"),
    });
    expect(started.turn.status).toBe("running");
    expect(h.runtime.prompts[0]).toMatchObject({ content: "hello", userMessageId: "6f1c1e2a-3b4d-4c5e-8f6a-7b8c9d0e1f2a", effectivePermissionMode: "ask" });
    const message: UiMessage = { id: "m1", role: "assistant", content: "hi", createdAt: "2026-09-18T00:00:01.000Z", status: "complete" };
    h.host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    h.host.ingest(envelope("s1", "rt_1", { type: "message_start", message: { ...message, status: "streaming" } }));
    h.host.ingest(envelope("s1", "rt_1", { type: "message_update", message: { ...message, status: "streaming" }, deltaText: "hi" }));
    h.host.ingest(envelope("s1", "rt_1", { type: "message_end", message }));
    h.host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: ["m1"] }));
    await flush();
    const sequenced = events.filter((event) => typeof event.sequence === "number").map((event) => event.sequence);
    expect(sequenced).toEqual([...sequenced].sort((a, b) => a - b));
    expect(new Set(sequenced).size).toBe(sequenced.length);
    expect(events.map((event) => event.kind)).toEqual(["turn.started", "item.started", "item.delta", "item.completed", "turn.completed", "session.changed"]);
    expect(events.find((event) => event.kind === "item.delta")?.afterSequence).toBe(2);
    const turn = await client.request<{ turn: RacpTurn }>("turn/get", { turnId: "rt_1" });
    expect(turn.turn.status).toBe("completed");
    expect(client.cursorFor("s1")).toEqual({ epoch: events[0]!.epoch, sequence: 5 });
  });

  it("returns the same turn for a repeated idempotency key and refuses a changed input", async () => {
    const h = await harness();
    const { client } = await h.connect(OWNER_TOKEN);
    await client.request("session/attach", { sessionId: "s1" });
    const first = await client.request<{ turn: RacpTurn }>("turn/start", { sessionId: "s1", input: { text: "hello" }, context: context("r1", "same") });
    const second = await client.request<{ turn: RacpTurn }>("turn/start", { sessionId: "s1", input: { text: "hello" }, context: context("r2", "same") });
    expect(second.turn.id).toBe(first.turn.id);
    expect(h.runtime.prompts).toHaveLength(1);
    await expect(client.request("turn/start", { sessionId: "s1", input: { text: "other" }, context: context("r3", "same") })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(client.request("turn/start", { sessionId: "s1", input: { text: "busy" }, context: context("r4") })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    const queued = await client.request<{ turn: RacpTurn }>("turn/start", { sessionId: "s1", admission: "queue", input: { text: "later" }, context: context("r5") });
    expect(queued.turn.status).toBe("queued");
    expect(queued.turn.queuePosition).toBe(1);
  });

  it("stops, interrupts, and cancels through the catalog and enforces the prompt limit", async () => {
    const h = await harness({ limits: { maxPromptBytes: 16 } });
    const { client } = await h.connect(OWNER_TOKEN);
    await client.request("session/attach", { sessionId: "s1" });
    await expect(client.request("turn/start", { sessionId: "s1", input: { text: "x".repeat(17) }, context: context("r0") })).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    const started = await client.request<{ turn: RacpTurn }>("turn/start", { sessionId: "s1", input: { text: "go" }, context: context("r1") });
    const queued = await client.request<{ turn: RacpTurn }>("turn/start", { sessionId: "s1", admission: "queue", input: { text: "next" }, context: context("r2") });
    await client.request("turn/stop", { turnId: started.turn.id });
    expect(h.runtime.stops).toEqual(["s1"]);
    await client.request("turn/interrupt", { turnId: started.turn.id });
    expect(h.runtime.aborts).toEqual([{ sessionId: "s1", turnId: started.turn.id }]);
    const canceled = await client.request<{ turn: RacpTurn }>("turn/cancel", { turnId: queued.turn.id });
    expect(canceled.turn.status).toBe("canceled");
    await expect(client.request("turn/cancel", { turnId: started.turn.id })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("adds one message to a running turn however often the request repeats", async () => {
    const h = await harness({ limits: { maxPromptBytes: 16 } });
    const { client } = await h.connect(OWNER_TOKEN);
    const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", { sessionId: "s1", input: { text: "go" }, context: context("r1") });
    const steer = (text: string, key: string) => client.request<{ turn: RacpTurn }>("turn/steer", { turnId: turn.id, input: { text }, context: context(key, key) });
    await expect(steer("x".repeat(17), "k0")).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    await expect(steer(" ", "k1")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const steered = vi.fn(async () => ({ accepted: true }));
    h.runtime.steer = steered;
    expect((await steer("also", "k2")).turn.id).toBe(turn.id);
    await steer("also", "k2");
    expect(steered).toHaveBeenCalledTimes(1);
  });

  it("delivers approval requests to a viewer and lets the owner resolve them once", async () => {
    const h = await harness();
    const ownerSide = await h.connect(OWNER_TOKEN);
    const viewerSide = await h.connect(VIEWER_TOKEN);
    await ownerSide.client.request("session/attach", { sessionId: "s1" });
    await ownerSide.client.request("events/subscribe", { scope: "session", sessionId: "s1" });
    await viewerSide.client.request("events/subscribe", { scope: "session", sessionId: "s1" });
    await ownerSide.client.request("turn/start", { sessionId: "s1", input: { text: "run" }, context: context("r1") });
    h.host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    h.host.ingest(
      envelope("s1", "rt_1", {
        type: "tool_permission_request",
        request: { requestId: "perm-1", sessionId: "s1", toolCallId: "c1", toolName: "Bash", argsPreview: "rm", risk: "high", reason: "shell" },
      }),
    );
    await flush();
    const requested = viewerSide.events.find((event) => event.kind === "approval.requested");
    expect(requested).toBeDefined();
    expect((requested!.payload as { allowedDecisions: string[] }).allowedDecisions).toEqual(["allow-once", "deny"]);
    await expect(viewerSide.client.request("approval/respond", { approvalId: "perm-1", decision: "allow-once", context: context("r2") })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const resolved = await ownerSide.client.request<{ status: string; alreadyResolved: boolean }>("approval/respond", { approvalId: "perm-1", decision: "deny", context: context("r3") });
    expect(resolved).toMatchObject({ status: "resolved", alreadyResolved: false });
    expect(h.approvals.tool).toEqual([{ requestId: "perm-1", decision: "deny" }]);
    const again = await ownerSide.client.request<{ alreadyResolved: boolean; decision: string }>("approval/respond", { approvalId: "perm-1", decision: "allow-once", context: context("r4") });
    expect(again).toMatchObject({ alreadyResolved: true, decision: "deny" });
    expect(h.approvals.tool).toHaveLength(1);
    await flush();
    expect(viewerSide.events.filter((event) => event.kind === "approval.resolved")).toHaveLength(1);
  });

  it("answers input requests and closes the subscription of a client that stops acknowledging", async () => {
    const h = await harness();
    const closed: unknown[] = [];
    const { client, events } = await h.connect(OWNER_TOKEN, { onSubscriptionClosed: (notice) => closed.push(notice) });
    await client.request("session/attach", { sessionId: "s1" });
    await client.request("events/subscribe", { scope: "session", sessionId: "s1" });
    await client.request("turn/start", { sessionId: "s1", input: { text: "ask" }, context: context("r1") });
    h.host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    h.host.ingest(envelope("s1", "rt_1", { type: "asktool_request", request: { requestId: "ask-1", sessionId: "s1", toolCallId: "c1", questions: [{ question: "Which?", options: ["a", "b"] }] } }));
    await flush();
    const input = events.find((event) => event.kind === "input.requested");
    expect(input).toBeDefined();
    await client.request("input/respond", { inputId: "ask-1", answers: [["a"]], context: context("r2") });
    expect(h.runtime.inputs).toEqual([{ requestId: "ask-1", sessionId: "s1", answers: [["a"]] }]);
    // Acknowledgements release the bound; without them a slow client is closed with a resumable cursor.
    for (let index = 0; index < 1_005; index += 1) {
      h.host.ingest(envelope("s1", "rt_1", { type: "message_end", message: { id: `m${index}`, role: "assistant", content: "x", createdAt: "2026-09-18T00:00:01.000Z", status: "complete" } }));
    }
    await flush();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ error: { code: "CLIENT_TOO_SLOW" }, lastSafeCursor: { sequence: expect.any(Number) } });
  });
});

describe("RACP-WS reconnect", () => {
  it("keeps the turn running across a drop and resumes events by cursor without a second prompt", async () => {
    const h = await harness();
    const { client, events, link } = await h.connect(OWNER_TOKEN, { reconnect: { enabled: true, baseDelayMs: 1 } });
    await client.request("session/attach", { sessionId: "s1" });
    await client.request("events/subscribe", { scope: "session", sessionId: "s1" });
    const started = await client.request<{ turn: RacpTurn }>("turn/start", { sessionId: "s1", input: { text: "long job" }, context: context("r1", "job-1") });
    h.host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    await flush();
    const before = events.length;
    link().drop();
    await flush();
    // Events that happened while disconnected are retained by the Host.
    h.host.ingest(envelope("s1", "rt_1", { type: "message_end", message: { id: "m1", role: "assistant", content: "still working", createdAt: "2026-09-18T00:00:01.000Z", status: "complete" } }));
    await flush();
    expect(client.state).toBe("connected");
    expect(h.runtime.aborts).toEqual([]);
    expect(h.runtime.stops).toEqual([]);
    const attach = await client.request<{ replayComplete: boolean; session: { activeTurnId?: string } }>("session/attach", { sessionId: "s1", after: client.cursorFor("s1") });
    expect(attach.replayComplete).toBe(true);
    expect(attach.session.activeTurnId).toBe(started.turn.id);
    const resumed = await client.request<{ replayComplete: boolean; starting: { sequence: number } }>("events/subscribe", { scope: "session", sessionId: "s1", after: client.cursorFor("s1") });
    expect(resumed.replayComplete).toBe(true);
    await flush();
    const replayed = events.slice(before).filter((event) => typeof event.sequence === "number");
    expect(replayed.map((event) => event.kind)).toEqual(["item.completed"]);
    // The same idempotency key after reconnect returns the same turn: nothing re-executes.
    const again = await client.request<{ turn: RacpTurn }>("turn/start", { sessionId: "s1", input: { text: "long job" }, context: context("r2", "job-1") });
    expect(again.turn.id).toBe(started.turn.id);
    expect(h.runtime.prompts).toHaveLength(1);
    // The old connection's subscription was released with it.
    expect(h.host.hub.subscriptionCount()).toBe(1);
  });

  it("falls back to a snapshot when the cursor is from another epoch or was evicted", async () => {
    const h = await harness({ limits: { replayWindowEvents: 3 } });
    const { client, events } = await h.connect(OWNER_TOKEN);
    await client.request("session/attach", { sessionId: "s1" });
    await client.request("events/subscribe", { scope: "session", sessionId: "s1" });
    await client.request("turn/start", { sessionId: "s1", input: { text: "go" }, context: context("r1") });
    h.host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    await flush();
    const early = client.cursorFor("s1")!;
    for (let index = 0; index < 6; index += 1) {
      h.host.ingest(envelope("s1", "rt_1", { type: "message_end", message: { id: `m${index}`, role: "assistant", content: "x", createdAt: "2026-09-18T00:00:01.000Z", status: "complete" } }));
    }
    await flush();
    const evicted = await client.request<{ replayComplete: boolean; resyncReason?: string; snapshot?: RacpSessionSnapshot }>("session/attach", { sessionId: "s1", after: early });
    expect(evicted.replayComplete).toBe(false);
    expect(evicted.resyncReason).toBe("evicted");
    expect(evicted.snapshot?.activeTurn?.id).toBe("rt_1");
    const otherEpoch = await client.request<{ replayComplete: boolean; resyncReason?: string }>("session/attach", { sessionId: "s1", after: { epoch: "ep_old", sequence: 1 } });
    expect(otherEpoch.resyncReason).toBe("epoch");
    const ahead = await client.request<{ resyncReason?: string }>("events/subscribe", { scope: "session", sessionId: "s1", after: { epoch: early.epoch, sequence: 999 } });
    expect(ahead.resyncReason).toBe("ahead");
    expect(events.length).toBeGreaterThan(0);
  });

  it("rejects in-flight requests on a drop with HOST_DISCONNECTED and reports state changes", async () => {
    const h = await harness();
    const states: string[] = [];
    const { client, link } = await h.connect(OWNER_TOKEN, { onStateChange: (state) => states.push(state) });
    const pending = client.request("connection/ping");
    link().drop();
    await expect(pending).rejects.toMatchObject({ code: "HOST_DISCONNECTED" });
    await flush();
    expect(client.state).toBe("disconnected");
    await expect(client.request("connection/ping")).rejects.toMatchObject({ code: "HOST_DISCONNECTED" });
    expect(states).toEqual(["connecting", "connected", "disconnected"]);
  });

  it("gives up after the reconnect budget and reports an error state", async () => {
    const h = await harness();
    const states: string[] = [];
    const { client, link } = await h.connect(OWNER_TOKEN, { reconnect: { enabled: true, baseDelayMs: 1, maxAttempts: 2 }, onStateChange: (state) => states.push(state) });
    await h.store.revokeDevice("dev_owner", "2026-09-18T00:00:00.000Z");
    link().drop();
    await flush();
    await flush();
    expect(states.at(-1)).toBe("error");
    expect(client.state).toBe("error");
  });
  it.each(["HOST_AUTH_FAILED", "HOST_VERSION_MISMATCH"])("stops automatic reconnect after non-retriable %s", async (errorCode) => {
    const h = await harness();
    let attempts = 0;
    let ended!: () => void;
    const failed = new Promise<void>((resolve) => { ended = resolve; });
    const { client, link } = await h.connect(OWNER_TOKEN, {
      reconnect: { enabled: true, maxAttempts: 2 }, sleep: async () => undefined,
      onReconnected: async () => { attempts++; throw Object.assign(new Error("action required"), { errorCode, retriable: false }); },
      onStateChange: (state) => { if (state === "error") ended(); },
    });
    try {
      link().drop();
      await failed;
      expect(attempts).toBe(1);
      expect(client.state).toBe("error");
    } finally { await client.close(); }
  });
});

describe("RACP 1.1 operation list and compatibility", () => {
  it("advertises exactly the operations this Host performs", async () => {
    const h = await harness();
    const { client } = await h.connect(OWNER_TOKEN);
    const operations = client.initialized?.operations ?? [];
    expect(operations).toEqual(expect.arrayContaining(["session/list", "turn/start", "workspace/read"]));
    for (const missing of ["terminal/open", "workspace/toolExecute", "workspace/files", "session/revoke", "session/archive", "attachment/create"]) {
      expect(operations, missing).not.toContain(missing);
      await expect(client.request(missing, {}), missing).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    }
    expect(operations).not.toContain("host/list");
  });

  it("serves a 1.0 client and connects to a 1.0 Host", async () => {
    const h = await harness();
    const auth = (await h.authenticator.authenticate({ authorization: `Bearer ${OWNER_TOKEN}`, urlHasToken: false, connectionId: "pending" }))!;
    const link = new MemoryLink();
    h.server.accept(auth, link.serverSide());
    const old = link.clientSide();
    old.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "connection/initialize", params: { protocolVersion: "1.0", client: { name: "old", version: "1" }, bindings: ["RACP-WS"], capabilities: {} } }));
    await flush();
    expect(JSON.parse(link.toClient[0]!)).toMatchObject({ result: { capabilities: { remoteHostProfile: true }, server: { hostId: "host_test" } } });

    const { server: _server, operations: _operations, ...rest } = JSON.parse(link.toClient[0]!).result;
    const hostLink = new MemoryLink();
    const host = hostLink.serverSide();
    host.onMessage((frame) => {
      const message = JSON.parse(frame);
      if (message.id === undefined) return;
      const result = message.method === "connection/initialize"
        ? { ...rest, protocolVersion: "1.0", server: { name: "aiuo-host", version: "0.25.0", hostId: "host_old" } }
        : { sessions: [] };
      host.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    const client = new RacpClient({ transport: async () => hostLink.clientSide(), client: { name: "new", version: "1" } });
    const init = await client.connect();
    expect(init.operations).toBeUndefined();
    expect(await client.request("session/list")).toEqual({ sessions: [] });
    await client.close();
  });

  it("lets a controller lower but not raise a session's permission mode", async () => {
    const h = await harness();
    const token = newDeviceToken();
    const save = (roles: RacpRole[]) => h.store.saveDevice({ deviceId: "dev_op", label: "phone", roles, tokenHash: hashToken(token), createdAt: "2026-09-18T00:00:00.000Z" });
    await save(["controller"]);
    const { client } = await h.connect(token);
    const raise = { sessionId: "s1", permissionMode: "auto" };
    await expect(client.request("session/configure", raise)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(client.request("session/create", { permissionMode: "auto" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    h.sessions.set("s1", { ...h.sessions.get("s1")!, permissionMode: "auto" });
    expect(await client.request("session/configure", { ...raise, permissionMode: "ask" })).toMatchObject({ session: { permissionMode: "ask" } });
    await save(["controller", "approver"]);
    const both = await h.connect(token);
    expect(await both.client.request("session/configure", raise)).toMatchObject({ session: { permissionMode: "auto" } });
  });
});

describe("RACP attachments", () => {
  it("runs a turn with uploaded attachments and keeps them for its device and session", async () => {
    const owners: string[] = [];
    const retained: string[] = [];
    const attachment = { id: "att_1", sessionId: "s1", name: "a.txt", mimeType: "text/plain", sizeBytes: 2, sha256: "0".repeat(64), status: "ready" as const, expiresAt: "2026-09-18T01:00:00.000Z" };
    const chunks: string[] = [];
    const h = await harness({ operations: { attachments: {
      create: async (_input, owner) => { owners.push(owner); return attachment; },
      append: async (_id, offset, bytes) => { chunks.push(`${offset}:${Buffer.from(bytes).toString()}`); return { receivedBytes: offset + bytes.byteLength }; },
      complete: async () => attachment,
      resolve: (ids, sessionId, owner) => {
        if (ids[0] !== "att_1" || sessionId !== "s1" || owner !== "dev_owner") throw Object.assign(new Error("unknown"), { code: "NOT_FOUND" });
        return [{ path: "/data/scratch/s1/a.txt", name: "a.txt", kind: "file" }];
      },
      retain: (ids) => { retained.push(...ids); },
      readBlob: async (ref) => ({ data: ref, sizeBytes: 1, eof: true }),
    } } });
    const { client } = await h.connect(OWNER_TOKEN);
    expect(client.initialized?.capabilities.attachments).toBe(true);
    await client.call("attachment/create", { sessionId: "s1", name: "a.txt", mimeType: "text/plain", sizeBytes: 2, sha256: "0".repeat(64) });
    await expect(client.call("attachment/create", { sessionId: "gone", name: "a.txt", mimeType: "text/plain", sizeBytes: 2, sha256: "0".repeat(64) })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const hostFile = { name: "a.md", mimeType: "text/markdown", sizeBytes: 2, sha256: "0".repeat(64) };
    await client.call("attachment/create", hostFile);
    expect(owners.splice(1)).toEqual(["dev_owner"]);
    await client.call("attachment/append", { attachmentId: "att_1", offset: 0, data: Buffer.from("hi").toString("base64") });
    await expect(client.call("attachment/append", { attachmentId: "att_1", offset: 2, data: "not base64!" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await client.call("attachment/complete", { attachmentId: "att_1" });
    const start = (attachments: string[]) => client.call("turn/start", { sessionId: "s1", input: { text: "read", attachments }, context: context("r1") });
    await expect(start(["att_2"])).rejects.toMatchObject({ code: "NOT_FOUND" });
    await start(["att_1"]);
    expect(h.runtime.prompts[0]?.attachments).toEqual([{ path: "/data/scratch/s1/a.txt", name: "a.txt", kind: "file" }]);
    expect({ owners, chunks, retained }).toEqual({ owners: ["dev_owner"], chunks: ["0:hi"], retained: ["att_1"] });
  });
});

describe("RACP mutations and slow clients", () => {
  it("runs a keyed mutation once and separates devices, input and failures", async () => {
    const h = await harness();
    const { client } = await h.connect(OWNER_TOKEN);
    const create = (title: string) => client.call("session/create", { title }, { idempotencyKey: "k1" });
    const [first, second] = await Promise.all([create("One"), create("One")]);
    expect(second.session.id).toBe(first.session.id);
    expect((await create("One")).session.id).toBe(first.session.id);
    expect(h.sessions.size).toBe(2);
    await expect(create("Two")).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    const fork = () => client.call("session/fork", { sessionId: "later" }, { idempotencyKey: "k2" });
    await expect(fork()).rejects.toMatchObject({ code: "NOT_FOUND" });
    h.sessions.set("later", { ...h.sessions.get("s1")!, id: "later" });
    expect((await fork()).session.id).toBe("later-fork");

    const token = newDeviceToken();
    await h.store.saveDevice({ deviceId: "dev_other", label: "other", roles: ["owner"], tokenHash: hashToken(token), createdAt: "2026-09-18T00:00:00.000Z" });
    const other = await h.connect(token);
    const theirs = await other.client.call("session/create", { title: "One" }, { idempotencyKey: "k1" });
    expect(theirs.session.id).not.toBe(first.session.id);
  });

  it("forgets old results within its bounds but never a running one", async () => {
    let now = 0;
    let finish!: (value: string) => void;
    let runs = 0;
    const ledger = new IdempotencyLedger({ maxEntries: 2, maxAgeMs: 100, now: () => now });
    const run = (key: string, work: () => Promise<string> = async () => `r${++runs}`) => ledger.run({ subject: "d", operation: "o", key }, {}, work);
    const running = run("slow", () => new Promise((resolve) => { finish = resolve; }));
    for (const key of ["a", "b", "c"]) await run(key);
    expect(await run("c")).toBe("r3");
    expect(await run("c")).toBe("r3");
    expect(await run("a")).toBe("r4");
    const joined = run("slow");
    finish("done");
    expect(await Promise.all([running, joined])).toEqual(["done", "done"]);
    now = 1_000;
    expect(await run("a")).toBe("r5");
  });

  it("drops ephemeral events first, then closes the stream of a client that stopped reading", async () => {
    const h = await harness();
    const closed: unknown[] = [];
    const slow = await h.connect(OWNER_TOKEN, { onSubscriptionClosed: (notice) => closed.push(notice) });
    const healthy = await h.connect(OWNER_TOKEN);
    for (const { client } of [slow, healthy]) await client.request("events/subscribe", { scope: "session", sessionId: "s1" });
    const publish = (kind: "session.changed" | "item.delta") => h.host.hub.publish({ scope: "session", sessionId: "s1", kind, revision: 0, payload: {} });
    publish("session.changed");
    slow.link().buffered = 3 * 1024 * 1024;
    publish("item.delta");
    publish("session.changed");
    slow.link().buffered = 4 * 1024 * 1024;
    publish("session.changed");
    publish("session.changed");
    await flush();
    expect(slow.events.map((event) => event.kind)).toEqual(["session.changed", "session.changed"]);
    expect(closed).toEqual([expect.objectContaining({ error: expect.objectContaining({ code: "CLIENT_TOO_SLOW" }), lastSafeCursor: expect.objectContaining({ sequence: 2 }) })]);
    expect(healthy.events).toHaveLength(5);
    slow.link().buffered = 0;
    await slow.client.request("events/subscribe", { scope: "session", sessionId: "s1", after: slow.client.cursorFor("s1") });
    await flush();
    expect(slow.events.map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
  });

  it("records each mutation without its parameters", async () => {
    const records: Array<Record<string, unknown>> = [];
    const h = await harness({ log: (_level, message, data) => { if (message === "racp mutation") records.push(data!); } });
    const owner = await h.connect(OWNER_TOKEN);
    const viewer = await h.connect(VIEWER_TOKEN);
    await owner.client.request("session/list");
    await owner.client.request("session/rename", { sessionId: "s1", title: "Secret plan" });
    await viewer.client.request("session/rename", { sessionId: "s1", title: "Secret plan" }).catch(() => undefined);
    expect(records).toMatchObject([
      { operation: "session/rename", subject: "dev_owner", outcome: "ok", sessionId: "s1" },
      { operation: "session/rename", subject: "dev_viewer", outcome: "FORBIDDEN", sessionId: "s1" },
    ]);
    expect(JSON.stringify(records)).not.toContain("Secret plan");
  });
});

describe("RACP-WS device revocation", () => {
  const revocable = async () => {
    const h: Awaited<ReturnType<typeof harness>> = await harness({
      operations: { revokeDevice: (deviceId) => h.store.revokeDevice(deviceId, "2026-09-18T00:00:00.000Z") },
    });
    const { token } = await h.authenticator.issuePairingToken(60_000);
    const pairing = await h.connect(token);
    const phone = await pairing.client.request<{ deviceId: string; deviceToken: string }>("connection/pair", { deviceLabel: "phone" });
    await pairing.client.close();
    return { h, phone, desktop: await h.connect(OWNER_TOKEN) };
  };

  it("closes every live connection of the device, cancels its queue, and refuses its return", async () => {
    const { h, phone, desktop } = await revocable();
    const first = await h.connect(phone.deviceToken);
    const second = await h.connect(phone.deviceToken);
    await first.client.request("events/subscribe", { scope: "session", sessionId: "s1" });
    await desktop.client.request("turn/start", { sessionId: "s1", input: { text: "run" }, context: context("r1") });
    const { turn } = await first.client.request<{ turn: RacpTurn }>("turn/start", { sessionId: "s1", admission: "queue", input: { text: "next" }, context: context("r2") });
    expect(await desktop.client.request("session/revoke", { deviceId: phone.deviceId })).toEqual({ revoked: true });
    expect(h.server.connectionCount()).toBe(1);
    await flush();
    expect([first.client.state, second.client.state, desktop.client.state]).toEqual(["disconnected", "disconnected", "connected"]);
    expect(await desktop.client.request("turn/get", { turnId: turn.id })).toMatchObject({ turn: { status: "canceled" } });
    await expect(h.connect(phone.deviceToken)).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    expect(await desktop.client.request("session/revoke", { deviceId: phone.deviceId })).toEqual({ revoked: false });
  });

  it("answers a device that revokes itself before closing it", async () => {
    const { h, phone, desktop } = await revocable();
    const self = await h.connect(phone.deviceToken);
    expect(await self.client.request("session/revoke", { deviceId: phone.deviceId })).toEqual({ revoked: true });
    await flush();
    expect(self.client.state).toBe("disconnected");
    expect(h.server.connectionCount()).toBe(1);
    expect(desktop.client.state).toBe("connected");
  });

  it("ignores frames that arrive while the socket closes and refuses an upgrade that raced revocation", async () => {
    const { h, phone, desktop } = await revocable();
    const raced = (await h.authenticator.authenticate({ authorization: `Bearer ${phone.deviceToken}`, urlHasToken: false, connectionId: "pending" }))!;
    let deliver!: (frame: string, byteLength: number) => void;
    const sent: string[] = [];
    const closes: number[] = [];
    const transport = {
      send: (frame: string) => { sent.push(frame); },
      close: (code: number) => { closes.push(code); },
      onMessage: (handler: typeof deliver) => { deliver = handler; },
      onClose: () => undefined,
    };
    const push = (id: number, method: string, params: unknown) => {
      const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      deliver(frame, Buffer.byteLength(frame));
    };
    h.server.accept(raced, transport);
    push(1, "connection/initialize", { protocolVersion: "1.0", client: { name: "raw", version: "1" }, bindings: ["RACP-WS"], capabilities: {} });
    await flush();
    expect(JSON.parse(sent[0]!)).toHaveProperty("result");
    await desktop.client.request("session/revoke", { deviceId: phone.deviceId });
    const before = sent.length;
    push(2, "session/rename", { sessionId: "s1", title: "Hijacked" });
    await flush();
    expect(sent).toHaveLength(before);
    expect(h.sessions.get("s1")?.title).toBe("Session s1");
    expect(h.server.accept(raced, transport)).toBeNull();
    expect(closes).toEqual([1008, 1008]);
  });

  it("leaves an unknown subject untouched", async () => {
    const { desktop } = await revocable();
    expect(await desktop.client.request("session/revoke", { deviceId: "dev_viewer_unknown" })).toEqual({ revoked: false });
    expect(desktop.client.state).toBe("connected");
  });
});

describe("RACP-WS remote-host profile", () => {
  it("creates, configures, forks, renames, and deletes sessions and publishes host events", async () => {
    const h = await harness();
    const { client, events } = await h.connect(OWNER_TOKEN);
    await client.request("events/subscribe", { scope: "host" });
    const created = await client.request<{ session: { id: string; title: string; permissionMode: string } }>("session/create", { title: "Remote job", permissionMode: "accept-edits" });
    expect(created.session.permissionMode).toBe("accept-edits");
    const configured = await client.request<{ session: { mode: string } }>("session/configure", { sessionId: created.session.id, mode: "plan" });
    expect(configured.session.mode).toBe("plan");
    const forked = await client.request<{ session: { id: string } }>("session/fork", { sessionId: created.session.id });
    expect(forked.session.id).toBe(`${created.session.id}-fork`);
    await client.request("session/rename", { sessionId: created.session.id, title: "Renamed" });
    expect(h.sessions.get(created.session.id)?.title).toBe("Renamed");
    await client.request("session/delete", { sessionId: forked.session.id });
    expect(h.sessions.has(forked.session.id)).toBe(false);
    await client.request("session/compact", { sessionId: created.session.id });
    await flush();
    expect(events.filter((event) => event.scope === "host").map((event) => event.kind)).toEqual(["session.created", "session.changed", "session.created", "session.changed"]);
    await expect(client.request("session/get", { sessionId: "nope" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("derives the Host-owned first-prompt title and reports a refusal", async () => {
    const h = await harness();
    const { client, events } = await h.connect(OWNER_TOKEN);
    await client.request("events/subscribe", { scope: "host" });
    const created = await client.request<{ session: { id: string; title: string } }>("session/create", {});
    expect(created.session.title).toBe("New session");

    const derived = await client.request<{ updated: boolean }>("session/deriveTitle", {
      sessionId: created.session.id,
      title: "First prompt label",
    });
    expect(derived.updated).toBe(true);
    const after = await client.request<{ session: { title: string } }>("session/get", { sessionId: created.session.id });
    expect(after.session.title).toBe("First prompt label");
    await flush();
    expect(events.filter((event) => event.scope === "host").map((event) => event.kind)).toEqual([
      "session.created",
      "session.changed",
    ]);

    // A session that left the placeholder state refuses the fallback.
    const stale = await client.request<{ updated: boolean }>("session/deriveTitle", {
      sessionId: created.session.id,
      title: "Second label",
    });
    expect(stale.updated).toBe(false);
    await expect(client.request("session/deriveTitle", { sessionId: created.session.id })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("serves projects and bounded workspace reads and maps Host path errors to stable codes", async () => {
    const h = await harness();
    const { client } = await h.connect(OWNER_TOKEN);
    const projects = await client.request<{ projects: Array<{ id: string }> }>("project/list");
    expect(projects.projects[0]?.id).toBe("proj");
    const registered = await client.request<{ project: { id: string; label: string } }>("project/register", { path: "/srv/app" });
    expect(registered.project).toMatchObject({ id: "proj-2", label: "app" });
    await expect(client.request("project/register", { path: "/srv/missing" })).rejects.toMatchObject({ code: "REMOTE_PATH_NOT_FOUND" });
    const browsed = await client.request<{ entries: unknown[] }>("project/browse", {});
    expect(browsed.entries).toHaveLength(1);
    const listed = await client.request<{ entries: Array<{ name: string }> }>("workspace/list", { sessionId: "s1", path: "" });
    expect(listed.entries[0]?.name).toBe("README.md");
    const read = await client.request<{ kind: string; content: string }>("workspace/read", { sessionId: "s1", path: "README.md" });
    expect(read).toMatchObject({ kind: "text", content: "hello" });
    await expect(client.request("workspace/read", { sessionId: "s1", path: "../etc/passwd" })).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    await expect(client.request("workspace/read", { sessionId: "s1" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const diff = await client.request<{ repo: boolean }>("workspace/diff", { sessionId: "s1" });
    expect(diff.repo).toBe(true);
    await expect(client.request("terminal/open", { sessionId: "s1" })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(client.request("attachment/create", {})).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  });

  it("rejects malformed params and oversized frames with typed errors", async () => {
    const h = await harness({ limits: { maxFrameBytes: 512 } });
    const { client, link } = await h.connect(OWNER_TOKEN);
    await expect(client.request("turn/start", { sessionId: "s1" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(client.request("session/attach", { sessionId: 42 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      client.request("session/create", { title: "Bad", expert: { pluginId: "p", expertId: "e", boundVersion: "1.0.0" } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      client.request("session/configure", { sessionId: "s1", mode: "ptc", expert: { pluginId: "p" } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    link().clientSide().send("x".repeat(600));
    await flush();
    const last = JSON.parse(link().toClient.at(-1)!) as { error?: { data?: { code?: string } } };
    expect(last.error?.data?.code).toBe("PAYLOAD_TOO_LARGE");
  });
});

/** Type-only assertion that the envelope import stays used. */
export type _Envelope = RacpEventEnvelope;

describe("owner-only workspace tool boundary", () => {
  it("restricts Skill operations to owners, exact inputs and matching response ids", async () => {
    const list = { path: "/repo", operation: "skills.list" };
    const read = { ...list, operation: "skills.read", id: "review" };
    const h = await harness({ operations: { workspaceFiles: { async read(input) {
      return input.operation === "skills.list" ? { skills: [] } : {
        skill: { id: "other", name: "Other", path: ".agents/skills/other.md", sizeBytes: 1 }, body: "x",
      };
    } } } });
    const { client } = await h.connect(OWNER_TOKEN);
    const viewer = await h.connect(VIEWER_TOKEN);
    for (const input of [list, read]) await expect(viewer.client.request("workspace/files", input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await client.request("workspace/files", list)).toEqual({ skills: [] });
    await expect(client.request("workspace/files", { ...read, id: "../other" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(client.request("workspace/files", read)).rejects.toMatchObject({ code: "INTERNAL" });
    await client.close();
    await viewer.client.close();
    const legacy = await (await harness()).connect(OWNER_TOKEN);
    await expect(legacy.client.request("workspace/files", list)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await legacy.client.close();
  });
  it("routes execute/shell/abort without model or session operations, and rejects viewer/extra fields", async () => {
    const calls: unknown[] = [];
    const shell = { id: "bash" as const, label: "Bash", dialect: "posix" as const, available: true, isDefault: true };
    const h = await harness({ operations: { workspaceTools: {
      async execute(input, owner) { calls.push({ input, owner }); return { ok: true, content: "remote result" }; },
      async abort(input, owner) { calls.push({ input, owner }); },
      async shell() { return shell; },
      async disconnect(connectionId) { calls.push({ disconnected: connectionId }); },
    } } });
    const { client } = await h.connect(OWNER_TOKEN);
    expect(client.initialized?.capabilities.workspaceTools).toBe(true);
    const input = { path: "/workspace", sessionId: "local-session", turnId: "local-turn", toolCallId: "call-1", toolName: "Read", args: { path: "a.txt" } };
    expect(await client.request("workspace/toolExecute", input)).toEqual({ ok: true, content: "remote result" });
    expect(await client.request("workspace/toolShell", {})).toEqual({ shell });
    await client.request("workspace/toolAbort", { sessionId: "local-session", toolCallId: "call-1" });
    expect(calls).toHaveLength(2);
    await expect(client.request("workspace/toolExecute", { ...input, providerApiKey: "fixture-only" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(client.request("workspace/toolExecute", { ...input, toolName: "provider.getSecret" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const viewer = await h.connect(VIEWER_TOKEN);
    await expect(viewer.client.request("workspace/toolExecute", input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(viewer.client.request("workspace/toolShell", {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.runtime.prompts).toHaveLength(0);
    await client.close();
    await flush();
    expect(calls).toHaveLength(3);
    await viewer.client.close();
  });
  it("fails closed when the paired Host lacks the tool service", async () => {
    const h = await harness(); const { client } = await h.connect(OWNER_TOKEN);
    await expect(client.request("workspace/toolShell", {})).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await client.close();
  });
});
