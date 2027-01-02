import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { IPC } = await import("@pi-desktop/shared");
const { createBackendRouter, makeRemoteSessionId } = await import(
  "../electron/main/remote/backend-router.ts"
);
const { createRemoteHostsBoot } = await import(
  "../electron/main/bootstrap/remote-hosts.ts"
);
const { createRemoteHostRegistry } = await import(
  "../electron/main/remote/remote-host-registry.ts"
);

function reversibleEncryption() {
  return {
    isAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`),
    decryptString: (buf) => {
      const text = buf.toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("cannot decrypt");
      return text.slice("enc:".length);
    },
  };
}

async function tmpDir() {
  const dir = await mkdtemp(join(tmpdir(), "boot-remote-"));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** A stand-in for the RacpClient-backed adapter. Records the calls so tests
 * can assert on them, and lets the test push RACP envelopes back. */
function fakeAdapter(options = {}) {
  const listeners = new Set();
  const requests = [];
  let state = "disconnected";
  return {
    requests,
    setState: next => { state = next; },
    state: () => state,
    async connect() {
      if (options.connectRejects) throw options.connectRejects;
      state = "connected";
    },
    async close() {
      state = "disconnected";
      listeners.clear();
    },
    push(envelope) {
      for (const listener of listeners) listener(envelope);
    },
    client: {
      request: async (method, params, timeoutMs) => {
        requests.push({ method, params, ...(timeoutMs ? { timeoutMs } : {}) });
        if (options.request && (method.startsWith("workspace/") || method.startsWith("project/"))) return options.request(method, params);
        if (method === "session/list") return { sessions: options.sessions ?? [] };
        if (method === "events/subscribe") return { subscriptionId: `sub-${params.sessionId ?? "host"}`, starting: { epoch: "e1", sequence: 1 }, replayComplete: true };
        if (method === "session/attach") {
          const session = options.sessions.find(row => row.id === params.sessionId);
          return { session, snapshot: { session, items: [], activeItems: [], pendingApprovals: [], pendingInputs: [], queuedTurns: [], hasMoreHistory: false, cursor: { epoch: "e1", sequence: 0 }, revision: 1, generatedAt: session.updatedAt } };
        }
        return { ok: true };
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
}
function makeSession(id) {
  return {
    id,
    title: id,
    mode: "chat",
    status: "idle",
    planningState: "inactive",
    permissionMode: "default",
    queuedTurnIds: [],
    revision: 1,
    createdAt: "2026-09-18T10:00:00.000Z",
    updatedAt: "2026-09-18T10:00:00.000Z",
  };
}

test("remote host summaries expose live connection lifecycle states", async () => {
  const { dir, cleanup } = await tmpDir();
  const started = Promise.withResolvers();
  const connected = Promise.withResolvers();
  const adapter = fakeAdapter();
  adapter.connect = () => { adapter.setState("connecting"); started.resolve(); return connected.promise.then(() => adapter.setState("connected")); };
  const boot = createRemoteHostsBoot({ dataDir: dir, encryption: reversibleEncryption(), router: createBackendRouter(),
    emit: () => {}, clientInfo: { name: "test", version: "1" }, buildAdapter: () => adapter });
  try {
    await boot.registry.upsert({ hostKey: "stateful", label: "Stateful", url: "wss://stateful", deviceToken: "t" });
    const opening = boot.open();
    await started.promise;
    assert.equal((await boot.list())[0].status, "connecting");
    connected.resolve();
    await opening;
    assert.deepEqual(await boot.list().then(([host]) => ({ connected: host.connected, status: host.status })), { connected: true, status: "connected" });
    adapter.setState("reconnecting");
    assert.equal((await boot.list())[0].status, "reconnecting");
    adapter.setState("error");
    const needsAction = (await boot.list())[0];
    assert.equal(needsAction.connected, false);
    assert.equal(needsAction.status, "action-required");
    await boot.removeHost("stateful");
  } finally { await boot.closeAll(); await cleanup(); }
});

test("open on an empty registry is a no-op: nothing registers, closeAll clean", async () => {
  const { dir, cleanup } = await tmpDir();
  const router = createBackendRouter();
  const boot = createRemoteHostsBoot({
    dataDir: dir,
    encryption: reversibleEncryption(),
    router,
    emit: () => undefined,
    clientInfo: { name: "test", version: "0.15.0" },
  });
  assert.equal(await boot.open(), 0);
  assert.equal(router.resolveBackend(IPC.invoke.sessionGet, [{ id: "remote:h:s" }]), null);
  await boot.closeAll();
  await cleanup();
});

test("open connects each paired host and registers a backend per listed session", async () => {
  const { dir, cleanup } = await tmpDir();
  const encryption = reversibleEncryption();
  const registry = createRemoteHostRegistry({ dataDir: dir, encryption });
  await registry.upsert({
    hostKey: "hostA",
    label: "A",
    url: "wss://a",
    deviceToken: "t-a",
  });
  await registry.upsert({
    hostKey: "hostB",
    label: "B",
    url: "wss://b",
    deviceToken: "t-b",
  });

  const adaptersByHost = new Map();
  const router = createBackendRouter();
  const events = [];
  const boot = createRemoteHostsBoot({
    dataDir: dir,
    encryption,
    router,
    emit: (channel, payload) => events.push({ channel, payload }),
    clientInfo: { name: "test", version: "0.15.0" },
    buildAdapter: (record) => {
      const adapter = fakeAdapter({
        sessions: [makeSession(`s-${record.hostKey}`)],
      });
      adaptersByHost.set(record.hostKey, adapter);
      return adapter;
    },
  });

  const opened = await boot.open();
  assert.equal(opened, 2);
  assert.ok(
    router.resolveBackend(IPC.invoke.sessionGet, [
      { id: makeRemoteSessionId("hostA", "s-hostA") },
    ]),
  );
  assert.ok(
    router.resolveBackend(IPC.invoke.sessionGet, [
      { id: makeRemoteSessionId("hostB", "s-hostB") },
    ]),
  );

  await boot.closeAll();
  for (const adapter of adaptersByHost.values()) {
    assert.equal(adapter.state(), "disconnected");
  }
  await cleanup();
});

test("a host whose connect fails is logged and skipped without killing the others", async () => {
  const { dir, cleanup } = await tmpDir();
  const encryption = reversibleEncryption();
  const registry = createRemoteHostRegistry({ dataDir: dir, encryption });
  await registry.upsert({ hostKey: "bad", label: "Bad", url: "wss://bad", deviceToken: "t" });
  await registry.upsert({ hostKey: "good", label: "Good", url: "wss://good", deviceToken: "t" });
  const router = createBackendRouter();
  const warnings = [];
  const boot = createRemoteHostsBoot({
    dataDir: dir,
    encryption,
    router,
    emit: () => undefined,
    clientInfo: { name: "test", version: "0.15.0" },
    log: (level, message) => {
      if (level === "warn") warnings.push(message);
    },
    buildAdapter: (record) =>
      record.hostKey === "bad"
        ? fakeAdapter({ connectRejects: Object.assign(new Error("no route"), { code: "REMOTE_CONNECTION_FAILED" }) })
        : fakeAdapter({ sessions: [makeSession(`s-${record.hostKey}`)] }),
  });
  const opened = await boot.open();
  assert.equal(opened, 1);
  assert.ok(warnings.some((message) => /bad failed to open/.test(message)));
  assert.ok(
    router.resolveBackend(IPC.invoke.sessionGet, [
      { id: makeRemoteSessionId("good", "s-good") },
    ]),
  );
  await boot.closeAll();
  await cleanup();
});

test("closeAll is idempotent and safe to call before open", async () => {
  const { dir, cleanup } = await tmpDir();
  const boot = createRemoteHostsBoot({
    dataDir: dir,
    encryption: reversibleEncryption(),
    router: createBackendRouter(),
    emit: () => undefined,
    clientInfo: { name: "test", version: "0.15.0" },
  });
  await boot.closeAll();
  await boot.closeAll();
  await cleanup();
});

test("closeAll cancels an opening adapter before awaiting open and owns cleanup once", async () => {
  const { dir, cleanup } = await tmpDir();
  const connecting = Promise.withResolvers();
  const started = Promise.withResolvers();
  const adapter = fakeAdapter({ sessions: [makeSession("late")] });
  let closes = 0;
  adapter.connect = () => { started.resolve(); return connecting.promise; };
  adapter.close = async () => { closes++; connecting.reject(new Error("connect canceled")); };
  const router = createBackendRouter();
  const boot = createRemoteHostsBoot({
    dataDir: dir, encryption: reversibleEncryption(), router, emit: () => undefined,
    clientInfo: { name: "test", version: "0.15.0" }, buildAdapter: () => adapter,
  });
  await boot.registry.upsert({ hostKey: "pending", label: "Pending", url: "wss://pending", deviceToken: "t" });
  const opening = boot.open().then(value => ({ value }), error => ({ error }));
  await started.promise;
  const closing = boot.closeAll();
  const again = boot.closeAll();
  const canceledAtShutdown = closes;
  // Release the fixture even on the old code, so the regression fails rather than hangs.
  connecting.resolve();
  const result = await opening;
  await Promise.all([closing, again]);
  await cleanup();
  assert.equal(canceledAtShutdown, 1, "shutdown must close a connecting adapter immediately");
  assert.ok(result.error, "an interrupted open must reject rather than report success");
  assert.equal(closes, 1, "open failure and closeAll share the same cleanup");
  assert.equal(router.resolveBackend(IPC.invoke.sessionGet, [{ id: makeRemoteSessionId("pending", "late") }]), null);
});

test("updateHost renames and moves a paired host while preserving its pinned Noise key", async () => {
  const { dir, cleanup } = await tmpDir();
  const seenRecords = [];
  const boot = createRemoteHostsBoot({
    dataDir: dir, encryption: reversibleEncryption(), router: createBackendRouter(), emit: () => undefined,
    clientInfo: { name: "test", version: "0.15.0" },
    buildAdapter: (record) => { seenRecords.push(record); return fakeAdapter(); },
  });
  await boot.addHost({
    hostKey: "mac-studio",
    label: "Studio",
    url: "ws://192.168.1.10:3712/v1/racp/ws",
    deviceToken: "tok",
    metadata: { transport: "direct", deviceId: "dev_1", noise: { hostId: "h_1", hostPublicKey: "pk_1" } },
  });
  const updated = await boot.updateHost({ hostKey: "mac-studio", label: "Mac Studio", endpoint: "192.168.1.25:3712" });
  assert.equal(updated.label, "Mac Studio");
  assert.equal(updated.url, "ws://192.168.1.25:3712/v1/racp/ws");
  assert.deepEqual(updated.endpoints, ["ws://192.168.1.25:3712/v1/racp/ws", "ws://192.168.1.10:3712/v1/racp/ws"]);
  const stored = (await boot.registry.list())[0];
  assert.deepEqual(stored.metadata?.noise, { hostId: "h_1", hostPublicKey: "pk_1" });
  assert.equal(seenRecords.at(-1).url, "ws://192.168.1.25:3712/v1/racp/ws");
  await boot.closeAll();
  await cleanup();
});

test("removeHost best-effort revokes device on the remote Host when online", async () => {
  const { dir, cleanup } = await tmpDir();
  const adapter = fakeAdapter();
  adapter.supports = (op) => op === "device/revoke";
  const boot = createRemoteHostsBoot({
    dataDir: dir, encryption: reversibleEncryption(), router: createBackendRouter(), emit: () => undefined,
    clientInfo: { name: "test", version: "0.15.0" }, buildAdapter: () => adapter,
  });
  await boot.addHost({
    hostKey: "box", label: "Box", url: "ws://10.0.0.5:3712/v1/racp/ws", deviceToken: "tok",
    metadata: { transport: "direct", deviceId: "dev_99" },
  });
  await boot.removeHost("box");
  assert.deepEqual(
    adapter.requests.filter((entry) => entry.method === "device/revoke").map((entry) => entry.params),
    [{ deviceId: "dev_99" }],
  );
  assert.deepEqual(await boot.list(), []);
  await boot.closeAll();
  await cleanup();
});

test("legacy SSH records stay readable on disk as action-required without opening a socket", async () => {
  const { dir, cleanup } = await tmpDir();
  let adapters = 0;
  const boot = createRemoteHostsBoot({
    dataDir: dir, encryption: reversibleEncryption(), router: createBackendRouter(), emit: () => undefined,
    clientInfo: { name: "test", version: "0.15.0" },
    buildAdapter: () => { adapters++; return fakeAdapter(); },
  });
  await boot.registry.upsert({
    hostKey: "old-ssh", label: "Old Linux", url: "ws://127.0.0.1:9443/v1/racp/ws", deviceToken: "tok",
    metadata: { transport: "ssh", ssh: { host: "old.example", remotePort: 9443, version: "0.25.0" } },
  });
  const opened = await boot.open();
  assert.equal(opened, 0);
  assert.equal(adapters, 0);
  const listed = await boot.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].status, "action-required");
  assert.equal(listed[0].legacySsh, true);
  assert.equal(listed[0].connected, false);
  await boot.closeAll();
  await cleanup();
});

test("closeAll closes the adapter without waiting for subscription cleanup to finish", async () => {
  const { dir, cleanup } = await tmpDir();
  const listing = Promise.withResolvers();
  const listed = Promise.withResolvers();
  const unsubscribing = Promise.withResolvers();
  const adapter = fakeAdapter();
  const request = adapter.client.request;
  adapter.client.request = (method, params) => {
    if (method === "session/list") { listed.resolve(); return listing.promise; }
    if (method === "events/unsubscribe") return unsubscribing.promise;
    return request(method, params);
  };
  let closes = 0;
  adapter.close = async () => { closes++; listing.reject(new Error("connection closed")); unsubscribing.resolve({ ok: true }); };
  const router = createBackendRouter();
  const boot = createRemoteHostsBoot({ dataDir: dir, encryption: reversibleEncryption(), router, emit: () => undefined,
    clientInfo: { name: "test", version: "0.15.0" }, buildAdapter: () => adapter });
  const opening = boot.addHost({ hostKey: "h", label: "Host", url: "wss://host", deviceToken: "t" }).catch(error => error);
  await listed.promise;
  const closing = boot.closeAll();
  const canceledAtShutdown = closes;
  listing.resolve({ sessions: [] });
  unsubscribing.resolve({ ok: true });
  await opening;
  await closing;
  await cleanup();
  assert.equal(canceledAtShutdown, 1);
  assert.equal(closes, 1);
  assert.equal(router.resolveBackend(IPC.invoke.sessionGet, [{ id: makeRemoteSessionId("h", "late") }]), null);
});

test("workspace execution keeps model configuration local and extends only the tool deadline", async () => {
  const { dir, cleanup } = await tmpDir();
  const adapter = fakeAdapter({ request: async () => ({ ok: true, content: "remote result" }) });
  const boot = createRemoteHostsBoot({ dataDir: dir, encryption: reversibleEncryption(), router: createBackendRouter(),
    emit: () => {}, clientInfo: { name: "test", version: "1" }, buildAdapter: () => adapter });
  try {
    await boot.addHost({ hostKey: "ssh", label: "SSH", url: "wss://fixture", deviceToken: "fixture-only" });
    const request = { hostKey: "ssh", path: "/workspace", sessionId: "local", turnId: "turn", toolCallId: "read", toolName: "Read", args: { path: "README.md" }, timeoutMs: 30_000 };
    assert.deepEqual(await boot.executeWorkspaceTool(request), { ok: true, content: "remote result" });
    const call = adapter.requests.find(row => row.method === "workspace/toolExecute");
    assert.equal(call.params.hostKey, undefined);
    assert.equal(call.timeoutMs, 45_000);
    assert.equal(call.params.sessionId, "local");
    assert.ok(!adapter.requests.some(row => /provider|session\/create|project\/register/.test(row.method)));
    await assert.rejects(boot.executeWorkspaceTool({ ...request, path: "relative" }), { errorCode: "INVALID_ARGUMENT" });
    await assert.rejects(boot.executeWorkspaceTool({ ...request, toolName: "Plugin" }), { errorCode: "INVALID_ARGUMENT" });
    await assert.rejects(boot.executeWorkspaceTool({ ...request, timeoutMs: 0 }), { errorCode: "INVALID_ARGUMENT" });
  } finally { await boot.closeAll(); await cleanup(); }
});

test("failed workspace execution cancels once and never replays a side effect", async () => {
  const { dir, cleanup } = await tmpDir();
  const adapter = fakeAdapter({ request: async (method) => {
    if (method === "workspace/toolExecute") throw Object.assign(new Error("disconnected"), { errorCode: "HOST_DISCONNECTED" });
    return { ok: true };
  } });
  const boot = createRemoteHostsBoot({ dataDir: dir, encryption: reversibleEncryption(), router: createBackendRouter(),
    emit: () => {}, clientInfo: { name: "test", version: "1" }, buildAdapter: () => adapter });
  try {
    await boot.addHost({ hostKey: "ssh", label: "SSH", url: "wss://fixture", deviceToken: "fixture-only" });
    await assert.rejects(boot.executeWorkspaceTool({ hostKey: "ssh", path: "/workspace", sessionId: "local", turnId: "turn", toolCallId: "write", toolName: "Write", args: { path: "out", content: "new" } }), { errorCode: "REMOTE_MUTATION_OUTCOME_UNKNOWN", retriable: false });
    assert.equal(adapter.requests.filter(row => row.method === "workspace/toolExecute").length, 1);
    assert.equal(adapter.requests.filter(row => row.method === "workspace/toolAbort").length, 1);
  } finally { await boot.closeAll(); await cleanup(); }
});

test("offline project browsing restores one connection shared by concurrent user entries", async () => {
  const { dir, cleanup } = await tmpDir();
  let builds = 0;
  const adapter = fakeAdapter({ request: async (method, params) => {
    if (method === "project/browse") return { path: params.path ?? "/remote", entries: [] };
    if (method === "workspace/files") return { files: [] };
    throw new Error(`unexpected method ${method}`);
  } });
  const boot = createRemoteHostsBoot({
    dataDir: dir, encryption: reversibleEncryption(), router: createBackendRouter(), emit: () => undefined,
    clientInfo: { name: "test", version: "0.15.0" }, buildAdapter: () => { builds++; return adapter; },
  });
  try {
    await boot.registry.upsert({ hostKey: "offline", label: "Offline", url: "wss://offline", deviceToken: "t" });
    assert.equal((await boot.list())[0].connected, false);
    const [browse, files, ready] = await Promise.all([
      boot.browseProjects("offline", "/remote/repo"),
      boot.workspaceFiles("offline", { operation: "list", root: "/remote/repo" }),
      boot.ensureReady("offline"),
    ]);
    assert.equal(browse.path, "/remote/repo");
    assert.deepEqual(files, { files: [] });
    assert.equal(ready.connected, true);
    assert.equal(builds, 1);
    assert.equal((await boot.list())[0].connected, true);
    await boot.ensureReady("offline");
    assert.equal(builds, 1, "ready connection must not restart");
    await boot.closeAll();
    await assert.rejects(boot.ensureReady("offline"), { errorCode: "AGENT_UNAVAILABLE" });
    assert.equal(builds, 1);
  } finally { await boot.closeAll(); await cleanup(); }
});

test("concurrent readiness failures share one attempt and allow a later explicit retry", async () => {
  const { dir, cleanup } = await tmpDir();
  let builds = 0;
  const failure = Object.assign(new Error("revoked"), { errorCode: "HOST_AUTH_FAILED", retriable: false });
  const boot = createRemoteHostsBoot({ dataDir: dir, encryption: reversibleEncryption(), router: createBackendRouter(),
    emit: () => {}, clientInfo: { name: "test", version: "1" },
    buildAdapter: () => { builds++; return fakeAdapter({ connectRejects: failure }); } });
  try {
    await boot.registry.upsert({ hostKey: "offline", label: "Offline", url: "wss://offline", deviceToken: "t" });
    const results = await Promise.allSettled([boot.ensureReady("offline"), boot.browseProjects("offline"),
      boot.workspaceFiles("offline", { operation: "list", root: "/repo" })]);
    assert.ok(results.every(result => result.status === "rejected" && result.reason === failure));
    assert.equal(builds, 1);
    assert.equal((await boot.list())[0].status, "action-required");
    await assert.rejects(boot.ensureReady("offline"), { errorCode: "HOST_AUTH_FAILED" });
    assert.equal(builds, 2);
    assert.equal((await boot.list())[0].status, "action-required", "auth failure remains visible after the adapter is closed");
    await boot.removeHost("offline");
    await assert.rejects(boot.ensureReady("offline"), { errorCode: "AGENT_UNAVAILABLE" });
    assert.equal(builds, 2);
  } finally { await boot.closeAll(); await cleanup(); }
});

test("shutdown cancels shared readiness and fences every concurrent waiter", async () => {
  const { dir, cleanup } = await tmpDir();
  const connecting = Promise.withResolvers();
  const started = Promise.withResolvers();
  let builds = 0;
  const adapter = fakeAdapter();
  adapter.connect = () => { started.resolve(); return connecting.promise; };
  adapter.close = async () => { connecting.reject(new Error("closed")); };
  const boot = createRemoteHostsBoot({ dataDir: dir, encryption: reversibleEncryption(), router: createBackendRouter(),
    emit: () => {}, clientInfo: { name: "test", version: "1" }, buildAdapter: () => { builds++; return adapter; } });
  try {
    await boot.registry.upsert({ hostKey: "offline", label: "Offline", url: "wss://offline", deviceToken: "t" });
    const waiters = Promise.allSettled([boot.ensureReady("offline"), boot.ensureReady("offline")]);
    await started.promise;
    await boot.closeAll();
    assert.ok((await waiters).every(result => result.status === "rejected"));
    assert.equal(builds, 1);
    assert.equal((await boot.list())[0].connected, false);
  } finally { await boot.closeAll(); await cleanup(); }
});

test("remote host persists last seen server version and kind for offline display", async () => {
  const { dir, cleanup } = await tmpDir();
  const encryption = reversibleEncryption();
  const adapter = fakeAdapter();
  adapter.initialized = () => ({
    server: { name: "aiuo-host", version: "0.31.2", kind: "aiuo-host" },
    principal: { roles: ["admin"] },
  });
  const boot1 = createRemoteHostsBoot({
    dataDir: dir, encryption, router: createBackendRouter(), emit: () => {},
    clientInfo: { name: "test", version: "1" }, buildAdapter: () => adapter,
  });
  try {
    await boot1.addHost({ hostKey: "srv", label: "Srv", url: "wss://srv", deviceToken: "t" });
    const online = (await boot1.list())[0];
    assert.equal(online.serverVersion, "0.31.2");
    assert.equal(online.serverKind, "aiuo-host");
  } finally {
    await boot1.closeAll();
  }
  const boot2 = createRemoteHostsBoot({
    dataDir: dir, encryption, router: createBackendRouter(), emit: () => {},
    clientInfo: { name: "test", version: "1" },
  });
  try {
    const offline = (await boot2.list())[0];
    assert.equal(offline.connected, false);
    assert.equal(offline.serverVersion, "0.31.2");
    assert.equal(offline.serverKind, "aiuo-host");
  } finally {
    await boot2.closeAll();
    await cleanup();
  }
});
