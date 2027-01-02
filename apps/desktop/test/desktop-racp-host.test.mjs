import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentHost } from "@pi-desktop/agent-host";
import { RacpClient, createRacpFeed, generateNoiseKeyPair, base64urlnopad, noiseTransport, pairNativeDevice, parsePairingUri, webSocketTransport } from "@pi-desktop/racp-client";
import { IPC } from "@pi-desktop/shared";
import { WebSocket } from "ws";
import { desktop, webui } from "./helpers/lan-webui-fixture.mjs";

const { createLanWebUiService } = await import("../electron/main/lan-webui/service.ts");
const { createDesktopRacpHost } = await import("../electron/main/racp-host/index.ts");
const settle = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));

/** Desktop with a real listener, RACP server and Agent Host over fake host-core and IPC handlers. */
async function setup(t, options = {}) {
  const dataDir = await realpath(await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "racp-desktop-")));
  const project = join(dataDir, "work");
  await mkdir(project);
  await writeFile(join(project, "README.md"), "# work\n");
  const now = "2026-12-29T00:00:00.000Z";
  const sessions = new Map([["s1", { id: "s1", title: "First", projectPath: project, mode: "agent", permissionMode: "auto", createdAt: now, updatedAt: now }]]);
  const projects = [{ id: 7, path: project, name: "work" }];
  const invoked = [];
  const rendered = [];
  let counter = 1;
  const handlers = {
    [IPC.invoke.sessionCreate]: async (input) => {
      const session = { id: `s${++counter}`, title: input.title ?? "New", projectPath: input.projectPath, mode: input.mode ?? "agent", permissionMode: "ask", createdAt: now, updatedAt: now };
      sessions.set(session.id, session);
      return { session };
    },
    [IPC.invoke.sessionConfigure]: async (id, config) => { sessions.set(id, { ...sessions.get(id), ...config }); return { session: sessions.get(id) }; },
    [IPC.invoke.sessionRename]: async (id, title) => { sessions.set(id, { ...sessions.get(id), title }); return { ok: true }; },
    [IPC.invoke.sessionDelete]: async (id) => {
      if (id === "busy") throw Object.assign(new Error("Cannot delete a running session"), { errorCode: "AGENT_BUSY" });
      sessions.delete(id);
      return { ok: true };
    },
  };
  const host = { async call(method, params = {}) {
    if (method === "session.list") return { sessions: [...sessions.values()] };
    if (method === "session.get") return { session: sessions.get(params.id) ?? null };
    if (method === "session.historyPage") return { messages: [], hasMoreBefore: false };
    if (method === "projects.list") return { projects };
    if (method === "project.groups.list") return { groups: [] };
    throw new Error(`unexpected host call ${method}`);
  } };
  const prompts = [];
  const decisions = [];
  const agentHost = new AgentHost({
    runtime: {
      prompt: async (request) => { prompts.push(request); return { turnId: `rt${prompts.length}` }; },
      stop: async () => ({ requested: true }), abort: async () => undefined, respondInput: async () => undefined,
    },
    sessions: {
      get: async (id) => (sessions.has(id) ? { planningState: "inactive", ...sessions.get(id) } : null),
      containsMessage: async () => false, history: async () => ({ items: [], hasMore: false }),
    },
    approvals: { resolveTool: async (id, decision) => { decisions.push([id, decision]); }, resolveContract: async () => undefined, listPendingTools: async () => [] },
    policy: { remoteMaxPermissionMode: "auto", applyCeilingToPairedDevices: true }, allowRemoteSessionGrants: true,
  });
  const deps = desktop({ dataDir }).workspaceDeps;
  let racp;
  const service = createLanWebUiService({
    workspace: deps, dataDir, ...(options.now ? { now: options.now } : {}), assets: () => new Map(), log: () => undefined,
    sendToRenderer: (channel, payload) => rendered.push([channel, payload]),
    createRacpHost: (access) => (racp = createDesktopRacpHost({
      ...access, ...(options.encryption ? { encryption: options.encryption } : {}), dataDir, version: "1.0.0", browseRoot: dataDir, getAgentHost: () => agentHost, getHost: () => host, log: () => undefined,
      invoke: async (channel, args) => { invoked.push(channel); return handlers[channel](...args); },
      sendToRenderer: (channel, payload) => { rendered.push([channel, payload]); racp.observeEvent(channel, payload); },
    })),
  });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await service.dispose();
    agentHost.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  const view = await service.admin({ kind: "start", address: "127.0.0.1", port: await freePort() });
  const { origin } = view;
  const url = `${origin.replace("http", "ws")}/v1/racp/ws`;
  async function pair(label) {
    const { code } = await service.admin({ kind: "issueCode" });
    const response = await fetch(`${origin}/pair`, { method: "POST", headers: { "Content-Type": "application/json", Connection: "close" }, body: JSON.stringify({ code: code.value, label }) });
    assert.equal(response.status, 200);
    const { devices } = await service.admin({ kind: "state" });
    return { cookie: response.headers.getSetCookie()[0].split(";")[0], id: devices.find((device) => device.label === label).id };
  }
  /** A browser: the platform WebSocket sends the cookie and Origin by itself. */
  async function connect(cookie, options = {}) {
    const BrowserSocket = class extends WebSocket { constructor(target, protocols) { super(target, protocols, { headers: { Cookie: cookie, Origin: origin } }); } };
    const client = new RacpClient({ transport: webSocketTransport({ url, WebSocket: BrowserSocket }), client: { name: "browser", version: "1" }, ...options });
    clients.push(client);
    await client.connect();
    return client;
  }
  const upgradeStatus = async (headers, target = url) => {
    const socket = new WebSocket(target, ["pi-racp.v1.jsonrpc"], { headers });
    socket.on("error", () => undefined);
    const [, response] = await once(socket, "unexpected-response");
    return response.statusCode;
  };
  return { service, agentHost, sessions, project, prompts, decisions, invoked, rendered, pair, connect, upgradeStatus, origin, url, racp: () => racp, dataDir };
}

async function freePort() {
  const { createServer } = await import("node:net");
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("only a paired browser on the serving origin may open the socket", async (t) => {
  const { pair, upgradeStatus, origin, url } = await setup(t);
  const { cookie } = await pair("phone");
  assert.equal(await upgradeStatus({ Origin: origin }), 401);
  assert.equal(await upgradeStatus({ Origin: origin, Cookie: "pi_lan=" + "a".repeat(43) }), 401);
  assert.equal(await upgradeStatus({ Cookie: cookie }), 403, "a missing Origin is refused");
  assert.equal(await upgradeStatus({ Cookie: cookie, Origin: "http://evil.example" }), 403);
  assert.equal(await upgradeStatus({ Cookie: cookie, Origin: origin, Host: "evil.example" }), 403);
  assert.equal(await upgradeStatus({ Cookie: cookie, Origin: origin }, `${url}?token=x`), 403);
  assert.equal(await upgradeStatus({ Cookie: cookie, Origin: origin }, url.replace("/v1/racp/ws", "/v1/other")), 404);
  assert.equal(await upgradeStatus({ Authorization: "Bearer pdt1.x", Origin: origin }), 401, "header credentials do not work here");
});

test("a paired browser controls sessions through Desktop's own handlers", async (t) => {
  const { pair, connect, project, sessions, prompts, invoked, rendered } = await setup(t);
  const client = await connect((await pair("phone")).cookie);
  assert.equal(client.initialized.server.kind, "desktop");
  assert.deepEqual(client.initialized.principal.roles, ["owner"]);
  assert.equal(client.supports("terminal/open"), false);
  assert.deepEqual((await client.call("project/list", {})).projects.map(({ id, label }) => [id, label]), [["7", "work"]]);
  assert.deepEqual((await client.call("session/list", {})).sessions.map(({ id, projectId }) => [id, projectId]), [["s1", "7"]]);

  const { session } = await client.call("session/create", { title: "From phone", projectId: "7", permissionMode: "accept-edits" }, { idempotencyKey: "k" });
  assert.equal((await client.call("session/create", { title: "From phone", projectId: "7", permissionMode: "accept-edits" }, { idempotencyKey: "k" })).session.id, session.id);
  assert.equal(sessions.get(session.id).projectPath, project);
  assert.equal(session.permissionMode, "accept-edits");
  assert.equal(invoked.filter((channel) => channel === IPC.invoke.sessionCreate).length, 1);
  await assert.rejects(client.call("session/create", { projectId: "404" }), { code: "NOT_FOUND" });
  await assert.rejects(client.call("session/delete", { sessionId: "busy" }), { code: "AGENT_BUSY" });

  assert.match((await client.call("workspace/read", { sessionId: "s1", path: "README.md" })).content, /# work/);
  await assert.rejects(client.call("workspace/read", { sessionId: "s1", path: "../lan-webui.json" }), { code: "REMOTE_PATH_FORBIDDEN" });
  await assert.rejects(client.call("project/browse", { path: "/" }), { code: "REMOTE_PATH_FORBIDDEN" });

  // The live Desktop policy decides, under a durable ceiling.
  await client.call("turn/start", { sessionId: "s1", input: { text: "go" }, context: { requestId: "r1" } });
  assert.deepEqual([prompts[0].effectivePermissionMode, prompts[0].permissionCeiling], ["auto", "auto"]);
  assert.ok(rendered.some(([channel, payload]) => channel === IPC.event.sessionsChanged && payload.sessionId === "s1"), "Desktop refreshes without navigating");
});

test("remote views follow changes made on Desktop", async (t) => {
  const { pair, connect, sessions, racp } = await setup(t);
  const events = [];
  let feed;
  const client = await connect((await pair("phone")).cookie, { onEvent: (event) => feed.handle(event) });
  feed = createRacpFeed({ client, onEvent: (event) => events.push(event), onSnapshot: () => undefined });
  await feed.watchHost();
  await settle();
  sessions.set("local", { ...sessions.get("s1"), id: "local", title: "Made on Desktop" });
  racp().observeInvoke(IPC.invoke.sessionCreate);
  await settle();
  sessions.set("local", { ...sessions.get("local"), title: "Renamed" });
  racp().observeEvent(IPC.event.sessionsChanged, {});
  await settle();
  sessions.delete("local");
  racp().observeInvoke(IPC.invoke.sessionDelete);
  racp().observeEvent(IPC.event.settingsChanged, { secret: "never sent" });
  racp().observeInvoke(IPC.invoke.sidebarPreferencesSet);
  await settle();
  assert.deepEqual(events.map(({ kind, sessionId, payload }) => [kind, sessionId ?? payload.topic]), [
    ["session.created", "local"], ["session.changed", "local"], ["host.changed", "setting"], ["host.changed", "project"], ["session.archived", "local"],
  ]);
  assert.equal(JSON.stringify(events).includes("never sent"), false);
});

test("an approval is decided once, whoever answers first", async (t) => {
  const { pair, connect, agentHost, decisions, rendered } = await setup(t);
  const phone = await connect((await pair("phone")).cookie);
  const tablet = await connect((await pair("tablet")).cookie);
  await phone.call("turn/start", { sessionId: "s1", input: { text: "go" }, context: { requestId: "r1" } });
  agentHost.ingest({ sessionId: "s1", turnId: "rt1", ts: Date.now(), event: { type: "tool_permission_request", request: { requestId: "p1", sessionId: "s1", toolName: "Bash", toolCallId: "c1", risk: "high", reason: "Runs a command", argsPreview: {}, turnId: "rt1" } } });
  const [first, second] = await Promise.all([phone, tablet].map((client) => client.call("approval/respond", { approvalId: "p1", decision: "allow-session", context: { requestId: "a" } })));
  assert.deepEqual(decisions, [["p1", "allow-session"]]);
  assert.deepEqual([first.alreadyResolved, second.alreadyResolved].sort(), [false, true]);
  assert.ok(rendered.some(([, payload]) => payload?.reason === "lan.webui.approval" && payload.sessionId === "s1"), "Desktop drops its card");
});

test("lowering or removing a device takes effect on its open connection", async (t) => {
  const { pair, connect, service } = await setup(t);
  const paired = await pair("phone");
  const other = await connect((await pair("laptop")).cookie);
  const phone = await connect(paired.cookie);
  const { devices } = await other.call("device/list", {});
  assert.deepEqual(devices.map(({ label, current }) => [label, current]).sort(), [["laptop", true], ["phone", false]]);

  await service.admin({ kind: "setRoles", id: paired.id, roles: ["viewer"] });
  await settle(50);
  assert.equal(phone.state, "disconnected");
  const viewer = await connect(paired.cookie);
  assert.deepEqual(viewer.initialized.principal.roles, ["viewer"]);
  await assert.rejects(viewer.call("session/rename", { sessionId: "s1", title: "x" }), { code: "FORBIDDEN" });

  assert.deepEqual(await other.call("device/revoke", { deviceId: devices.find(({ label }) => label === "phone").id }), { revoked: true });
  await settle(50);
  assert.equal(viewer.state, "disconnected");
  await assert.rejects(connect(paired.cookie));

  await other.call("device/setRoles", { deviceId: devices.find(({ current }) => current).id, roles: ["controller"] });
  await settle(50);
  assert.equal(other.state, "disconnected", "a device that lowers itself gets its answer, then reconnects with less");
  await service.admin({ kind: "stop" });
  await assert.rejects(connect(paired.cookie));
});

/** A phone: scan the QR payload, then connect with the stored credential. */
function phone(setupResult, t) {
  const { service } = setupResult;
  const client = { name: "app", version: "1" };
  return {
    async scan() {
      const { appPairing, error } = await service.admin({ kind: "issueAppPairing" });
      assert.equal(error, null);
      return parsePairingUri(appPairing.uri);
    },
    pair: (pairing, label = "My phone") => pairNativeDevice(pairing, { label, client, WebSocket }),
    async connect({ url, hostId, hostPublicKey, deviceToken }) {
      const racp = new RacpClient({ transport: noiseTransport({ url, hostId, hostPublicKey, token: deviceToken, WebSocket }), client });
      t.after(() => racp.close());
      await racp.connect();
      return racp;
    },
  };
}

test("the phone app pairs by QR code and controls Desktop over an encrypted channel", async (t) => {
  const host = await setup(t);
  const { scan, pair, connect } = phone(host, t);
  const pairing = await scan();
  assert.deepEqual(pairing.endpoints, [host.url]);
  const device = await pair(pairing);
  const listed = (await host.service.admin({ kind: "state" })).devices;
  assert.deepEqual(listed.map(({ label, kind, roles }) => [label, kind, roles]), [["My phone", "app", ["owner"]]]);
  await assert.rejects(pair(pairing), { code: "REMOTE_AUTH_FAILED" }, "a code works once");

  const client = await connect(device);
  assert.equal((await client.call("session/list", {})).sessions[0].id, "s1");
  await client.call("turn/start", { sessionId: "s1", input: { text: "x".repeat(200_000) }, context: { requestId: "big" } });
  assert.equal(host.prompts.length, 1);

  // Neither credential works outside its own profile.
  assert.equal(await host.upgradeStatus({ Origin: host.origin, Cookie: `pi_lan=${device.deviceToken}` }), 401);
  const { cookie } = await host.pair("browser");
  await assert.rejects(connect({ ...device, deviceToken: cookie.split("=")[1] }), { code: "REMOTE_AUTH_FAILED" });
  await assert.rejects(connect({ ...device, hostPublicKey: base64urlnopad.encode(generateNoiseKeyPair().publicKey) }), { retriable: false });

  await host.service.admin({ kind: "revoke", id: listed[0].id });
  await settle();
  await assert.rejects(connect(device), { code: "REMOTE_AUTH_FAILED" });
});

test("an app pairing expires, and a new Host key removes paired apps only", async (t) => {
  let time = Date.now();
  const host = await setup(t, { now: () => time });
  const { scan, pair, connect } = phone(host, t);
  const expired = await scan();
  time += 5 * 60_000;
  await assert.rejects(pair(expired), { code: "REMOTE_AUTH_FAILED" });
  assert.equal((await host.service.admin({ kind: "state" })).appPairing, null);

  const device = await pair(await scan());
  await host.pair("browser");
  const { devices } = await host.service.admin({ kind: "resetAppKey" });
  assert.deepEqual(devices.map(({ kind }) => kind), ["browser"]);
  await assert.rejects(connect(device), { retriable: false });
  const again = await scan();
  assert.equal(again.hostId, device.hostId);
  assert.notEqual(again.hostPublicKey, device.hostPublicKey);
  await connect(await pair(again));
});

test("Public WebUI pairs and authenticates the phone app over a reverse proxy without LAN WebUI", async (t) => {
  const host = await setup(t);
  await host.service.admin({ kind: "stop" });
  assert.equal((await host.service.admin({ kind: "state" })).running, false);

  const publicPort = await freePort();
  const password = "public proxy app test password";
  const started = await host.service.admin({ kind: "public", action: "start", port: publicPort, password });
  assert.equal(started.running, false);
  assert.equal(started.publicAccess.running, true);

  // Plain HTTP/WS public URLs are rejected.
  const invalid = await host.service.admin({ kind: "public", action: "issueAppPairing", publicUrl: "http://pi.example.com" });
  assert.equal(invalid.publicAccess.error, "INVALID_PUBLIC_URL");
  assert.equal(invalid.publicAccess.appPairing, null);

  // Bare HTTPS domain normalizes, persists publicUrl, and emits wss://.../v1/racp/ws.
  const issued = await host.service.admin({ kind: "public", action: "issueAppPairing", publicUrl: "pi.example.com" });
  assert.equal(issued.publicAccess.error, null);
  assert.equal(issued.publicAccess.publicUrl, "https://pi.example.com");
  const pairing = parsePairingUri(issued.publicAccess.appPairing.uri);
  assert.deepEqual(pairing.endpoints, ["wss://pi.example.com/v1/racp/ws"]);

  // Without X-Forwarded-Proto: https, the proxy listener refuses the Noise upgrade.
  const upstreamUrl = `ws://127.0.0.1:${publicPort}/v1/racp/ws`;
  const refused = new WebSocket(upstreamUrl, ["pi-racp.v1.noise"], { headers: { Host: "pi.example.com" } });
  refused.on("error", () => undefined);
  const [, refusedResponse] = await once(refused, "unexpected-response");
  assert.equal(refusedResponse.statusCode, 403);

  // Simulate Cloudflare Tunnel / Nginx / Caddy forwarding wss://pi.example.com/v1/racp/ws to 127.0.0.1:publicPort.
  const ProxySocket = class extends WebSocket {
    constructor(_target, protocols) {
      super(upstreamUrl, protocols, { headers: { Host: "pi.example.com", "X-Forwarded-Proto": "https" } });
    }
  };
  const clientInfo = { name: "app", version: "1" };
  const paired = await pairNativeDevice(pairing, { label: "Remote iPhone", client: clientInfo, WebSocket: ProxySocket });
  const afterPair = await host.service.admin({ kind: "state" });
  assert.deepEqual(afterPair.publicAccess.devices.map(({ label, kind, roles }) => [label, kind, roles]), [["Remote iPhone", "app", ["owner"]]]);
  assert.equal(afterPair.publicAccess.appPairing, null);

  const connectPhone = async (device = paired) => {
    const racp = new RacpClient({
      transport: noiseTransport({ url: device.url, hostId: device.hostId, hostPublicKey: device.hostPublicKey, token: device.deviceToken, WebSocket: ProxySocket }),
      client: clientInfo,
    });
    t.after(() => racp.close());
    await racp.connect();
    return racp;
  };
  const client = await connectPhone();
  assert.equal((await client.call("session/list", {})).sessions[0].id, "s1");

  // Password rotation invalidates browser logins but preserves Noise-paired apps.
  await host.service.admin({ kind: "public", action: "password", password: "rotated public proxy test password" });
  assert.equal((await host.service.admin({ kind: "state" })).publicAccess.devices.length, 1);
  const clientAfterRotate = await connectPhone();
  assert.equal((await clientAfterRotate.call("session/list", {})).sessions[0].id, "s1");

  // Saved public-webui.json persists publicUrl and the hashed app device (never raw token).
  const savedPublic = JSON.parse(await readFile(join(host.dataDir, "public-webui.json"), "utf8"));
  assert.equal(savedPublic.publicUrl, "https://pi.example.com");
  assert.equal(savedPublic.devices.length, 1);
  assert.equal(savedPublic.devices[0].kind, "app");
  assert.ok(!JSON.stringify(savedPublic).includes(paired.deviceToken));

  // Resetting the Host key revokes the paired app and forces a fresh scan.
  const reset = await host.service.admin({ kind: "public", action: "resetAppKey" });
  assert.deepEqual(reset.publicAccess.devices, []);
  await assert.rejects(connectPhone(), { retriable: false });
});

test("the app key is sealed by the OS and never replaced when it cannot be read", async (t) => {
  const { createHostIdentity } = await import("../electron/main/racp-host/identity.ts");
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "racp-identity-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let locked = false;
  const flip = (bytes) => Buffer.from(bytes).map((byte) => byte ^ 0x5a);
  const encryption = {
    isAvailable: () => !locked,
    encryptString: (plain) => flip(Buffer.from(plain)),
    decryptString: (bytes) => { if (locked) throw new Error("locked"); return Buffer.from(flip(bytes)).toString(); },
  };
  const first = createHostIdentity(dataDir, encryption);
  assert.equal(first.appKey(), null, "no key before an app pairs");
  const key = first.ensureAppKey();
  const file = await readFile(join(dataDir, "racp-host.json"), "utf8");
  assert.ok(!file.includes(Buffer.from(key.secretKey).toString("base64")));
  assert.deepEqual(createHostIdentity(dataDir, encryption).appKey(), key);
  locked = true;
  assert.throws(() => createHostIdentity(dataDir, encryption).ensureAppKey(), /locked/);
  assert.equal(await readFile(join(dataDir, "racp-host.json"), "utf8"), file);
});

test("the session catalog organizes with revisions and refuses sends to archived work", async (t) => {
  const fake = await webui(t);
  const client = await (await fake.pair()).connect();
  const { items: projects } = await client.call("project/catalog", {});
  assert.deepEqual(projects.map(({ id, label }) => [id, label]), [["g-a", "Alpha"], ["g-b", "Beta"]]);
  assert.deepEqual((await client.call("session/catalog", { projectId: "g-a", query: "login" })).items.map(({ id }) => id), ["s-a1"]);

  const { session } = await client.call("session/create", { projectId: "g-b" }, { idempotencyKey: "one" });
  assert.equal(fake.sessions.find(({ id }) => id === session.id).projectPath, "/work/b");
  await client.call("project/organize", { projectId: "g-a", revision: projects[0].revision, archived: true });
  await assert.rejects(client.call("project/organize", { projectId: "g-a", revision: projects[0].revision, archived: false }), { code: "CONFLICT" });
  await assert.rejects(client.call("session/create", { projectId: "g-a" }), { code: "ARCHIVED" });
  const send = (sessionId, requestId) => client.call("turn/start", { sessionId, input: { text: "go" }, context: { requestId } });
  await assert.rejects(send("s-a1", "r1"), { code: "ARCHIVED" });
  await send("s-tmp", "r2");
  assert.deepEqual(fake.turns.map(({ params }) => params.sessionId), ["s-tmp"]);

  // The conversation names a turn that Stop accepts.
  const { activeTurnId } = await client.call("session/conversation", { sessionId: "s-tmp" });
  await client.call("turn/interrupt", { turnId: activeTurnId });
  assert.equal(fake.activeTurns.has("s-tmp"), false);
});

test("a view-only device reads the catalog but changes nothing", async (t) => {
  const fake = await webui(t);
  const client = await (await fake.pair("Viewer", ["viewer"])).connect();
  const { items: [session] } = await client.call("session/catalog", {});
  assert.equal((await client.call("session/conversation", { sessionId: "s-a1" })).session.id, "s-a1");
  await assert.rejects(client.call("session/organize", { sessionId: session.id, revision: session.revision, pinned: true }), { code: "FORBIDDEN" });
  await assert.rejects(client.call("session/selectModel", { sessionId: "s-a1", providerId: "local-ai", modelId: "swift-chat", revision: "x" }), { code: "FORBIDDEN" });
  assert.deepEqual(fake.meta.sessionMeta, {});
});
