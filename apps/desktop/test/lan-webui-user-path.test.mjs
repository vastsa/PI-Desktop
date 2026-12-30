import assert from "node:assert/strict";
import { once } from "node:events";
import { get, request } from "node:http";
import { text } from "node:stream/consumers";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
import { browser, send, webui } from "./helpers/lan-webui-fixture.mjs";

async function setup(t, options = {}) {
  const fixture = await webui(t, { ...options, assets: new Map([["/index.html", { type: "text/html", body: "<p>ok</p>" }]]) });
  const stranger = browser(fixture.origin);
  assert.equal((await stranger.request("GET", "/session")).status, 401);
  assert.equal((await stranger.request("GET", "/pair/status")).status, 401);
  const { page, connect } = await fixture.pair("iPhone");
  assert.equal(fixture.server.code(), null);
  assert.equal(fixture.server.devices()[0].label, "iPhone");
  assert.deepEqual(await page.request("GET", "/pair/status"), { status: 200, body: { state: "paired" } });
  const phone = await connect();
  const ids = async (operation, params = {}) => (await phone.call(operation, params)).items.map(({ id }) => id);
  return { ...fixture, page, connect, phone, ids, conversation: (sessionId) => phone.call("session/conversation", { sessionId }) };
}

test("pair, browse all local projects, create, chat and organize from a phone", async (t) => {
  const { phone, connect, ids, conversation, calls, turns, activeTurns, meta, server } = await setup(t);

  // No project choices are required; the SSH-backed group stays hidden.
  assert.deepEqual(await ids("project/catalog"), ["g-a", "g-b"]);
  // A session on a secondary root belongs to its logical group.
  assert.deepEqual(await ids("session/catalog", { projectId: "g-b" }), ["s-b1"]);
  const alpha = await phone.call("session/catalog", { projectId: "g-a" });
  assert.deepEqual(alpha.items.map((s) => [s.id, s.readOnly, s.mode]), [["s-a1", false, undefined], ["s-plan", false, "plan"]]);

  // Conversation projection: no tool output, no nested subagent rows.
  const chat = await conversation("s-a1");
  assert.deepEqual(chat.messages.items.map((m) => [m.role, m.text]), [["user", "hello"], ["assistant", "hi there"], ["tool", "Bash"]]);
  assert.equal(JSON.stringify(chat).includes("/secret/path"), false);
  assert.equal((await conversation("s-b1")).waiting, "approval");
  await assert.rejects(phone.call("session/create", { projectId: "g-r" }), { code: "NOT_FOUND" });

  // New session in the explicit project; a double tap with the same key creates one.
  const create = async () => (await phone.call("session/create", { projectId: "g-b" }, { idempotencyKey: "create-key-123" })).session.id;
  const sessionId = await create();
  assert.equal(await create(), sessionId);
  assert.deepEqual(calls.filter(([c]) => c === "create").map(([, [input]]) => input.projectPath), ["/work/b"]);

  // Busy sessions reject unless queued; a queued turn can be cancelled and the active one stopped.
  await send(phone, sessionId, "hi");
  assert.equal(turns[0].params.sessionId, sessionId);
  await assert.rejects(send(phone, sessionId, "again"), { code: "AGENT_BUSY" });
  const queued = await send(phone, sessionId, "later", { queue: true });
  const { queue, activeTurnId } = await conversation(sessionId);
  assert.deepEqual(queue.map((q) => [q.id, q.text]), [[queued, "later"]]);
  await phone.call("turn/cancel", { turnId: queued });
  assert.deepEqual((await conversation(sessionId)).queue, []);
  await phone.call("turn/interrupt", { turnId: activeTurnId });
  assert.equal(activeTurns.has(sessionId), false);

  // Organize with optimistic revisions; a stale revision is a conflict.
  const row = async () => (await phone.call("session/catalog", { projectId: "g-a" })).items.find((s) => s.id === "s-a1");
  const organize = (revision, change) => phone.call("session/organize", { sessionId: "s-a1", revision, ...change });
  const before = await row();
  await organize(before.revision, { pinned: true });
  assert.equal(meta.sessionMeta["s-a1"].pinned, true);
  await assert.rejects(organize(before.revision, { archived: true }), { code: "CONFLICT" });
  await organize((await row()).revision, { name: "Fix login flow" });
  assert.deepEqual(calls.find(([c]) => c === "rename")[1], ["s-a1", "Fix login flow"]);
  assert.equal(meta.sessionMeta["s-a1"].manualTitle, true);

  // Archive is reversible and hides the session from the default list.
  await organize((await row()).revision, { archived: true });
  assert.deepEqual(await ids("session/catalog", { projectId: "g-a" }), ["s-plan"]);
  assert.deepEqual(await ids("session/catalog", { projectId: "g-a", archived: true }), ["s-a1"]);
  const [project] = (await phone.call("project/catalog", {})).items;
  await phone.call("project/organize", { projectId: "g-a", revision: project.revision, pinned: true });
  assert.equal(meta.projectMeta["/work/a"].pinned, true);
  assert.ok(calls.some(([c]) => c === "notify"), "Desktop was told to refresh without navigating");

  // Revoking the device ends access immediately.
  server.revoke(server.devices()[0].id);
  await assert.rejects(ids("project/catalog"));
  await assert.rejects(connect());
});

test("a page from before RACP is told to reload, whatever it asks for", { timeout: 5_000 }, async (t) => {
  const { page, origin, calls, turns } = await setup(t);
  for (const path of ["/v1/me", "/v1/projects", "/v1/sessions/s-a1", "/v1/events", "/v1/sessions/s-a1/events"]) {
    assert.deepEqual(await page.request("GET", path), { status: 410, body: { code: "RELOAD_REQUIRED" } }, path);
  }
  for (const path of ["/v1/sessions", "/v1/sessions/s-a1/turns", "/v1/sessions/s-a1/organize", "/v1/turns/x:interrupt", "/v1/logout"]) {
    assert.deepEqual(await page.request("POST", path, { text: "hi", projectId: "g-a" }), { status: 410, body: { code: "RELOAD_REQUIRED" } }, path);
  }
  assert.equal((await page.request("GET", "/session")).status, 200, "the pairing itself still works");

  // An upload still being written gets its answer instead of a cut connection.
  const body = "--lan\r\nContent-Disposition: form-data; name=\"text\"\r\n\r\nfixture\r\n--lan--\r\n";
  const outgoing = request(`${origin}/v1/sessions/s-a1/turns`, {
    method: "POST",
    headers: { Connection: "keep-alive", "Content-Type": "multipart/form-data; boundary=lan", "Content-Length": Buffer.byteLength(body) },
  });
  outgoing.flushHeaders();
  const [response] = await once(outgoing, "response");
  assert.equal(response.statusCode, 410);
  assert.equal(response.headers.connection, "keep-alive");
  outgoing.end(body);
  assert.deepEqual(JSON.parse(await text(response)), { code: "RELOAD_REQUIRED" });
  assert.deepEqual([calls, turns], [[], []]);
});

test("a task started on Desktop names itself and keeps its model on an open phone", async (t) => {
  const { phone, sessions, calls } = await setup(t);
  const session = sessions.find((item) => item.id === "s-a1");
  const { revision } = await phone.call("session/models", { sessionId: "s-a1" });
  for (const task of [{ kind: "plan", phase: "writing" }, { kind: "goal", phase: "paused" }]) {
    session.task = task;
    const { items } = await phone.call("session/catalog", { projectId: "g-a" });
    const row = items.find((item) => item.id === session.id);
    assert.deepEqual([row.readOnly, row.mode], [false, task.kind]);
    await assert.rejects(phone.call("session/selectModel", { sessionId: "s-a1", providerId: "local-ai", modelId: "steady-chat", revision }), { code: "READ_ONLY" });
  }
  assert.equal(calls.some(([channel]) => channel === "configure"), false);
});

test("only a turn a phone started re-reads Desktop's open conversation when it ends", async (t) => {
  const { phone, rendered, activeTurns, endTurn } = await setup(t);
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  const rereads = () => rendered.filter(([channel, payload]) => channel === IPC.event.sessionsChanged && payload.sessionId === "s-a1").length;

  // Desktop's own turn already holds its live rows; its end reloads nothing.
  activeTurns.set("s-a1", "desktop-turn");
  endTurn("s-a1");
  await settled();
  assert.equal(rereads(), 0);

  // A phone turn and a second send queued behind it. Each admission already
  // notified Desktop; their ends must re-read the open transcript.
  await send(phone, "s-a1", "first");
  await send(phone, "s-a1", "second", { queue: true });
  const admitted = rereads();
  endTurn("s-a1");
  await settled();
  assert.equal(rereads(), admitted + 1, "the first phone turn ended");
  assert.ok(activeTurns.has("s-a1"), "the queued turn started");
  endTurn("s-a1");
  await settled();
  assert.equal(rereads(), admitted + 2, "the queued phone turn ended");

  // With no phone turn left, later Desktop turns stop re-reading again.
  activeTurns.set("s-a1", "desktop-turn-2");
  endTurn("s-a1");
  await settled();
  assert.equal(rereads(), admitted + 2);
});

async function getWithHeaders(url, headers) {
  const [response] = await once(get(url, { headers }), "response");
  return { status: response.statusCode, headers: response.headers, body: await text(response) };
}

test("a reverse-proxied page explains how to connect without disclosing the listener or granting access", async (t) => {
  const { origin, server } = await setup(t);
  const { value: code } = server.issueCode();
  const headers = {
    Host: "outside.example",
    Forwarded: `host=${new URL(origin).host};proto=http`,
    "X-Forwarded-Host": new URL(origin).host,
    "X-Forwarded-Proto": "http",
  };
  for (const [path, language, hint] of [["/", "zh-CN,zh;q=0.9", /局域网 WebUI/], ["/index.html", "fr", /LAN WebUI/]]) {
    const result = await getWithHeaders(`${origin}${path}`, {
      ...headers, Accept: "text/html,application/xhtml+xml,*/*;q=0.8", "Accept-Language": language,
    });
    assert.equal(result.status, 403);
    assert.match(result.headers["content-type"], /^text\/html/);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.match(result.headers["content-security-policy"], /default-src 'none'/);
    assert.equal(result.headers["set-cookie"], undefined);
    assert.match(result.body, /FORBIDDEN_ORIGIN/);
    assert.match(result.body, hint);
    assert.match(result.body, /VPN/);
    assert.doesNotMatch(result.body, /127\.0\.0\.1|outside\.example|<script|<form|iPhone/i);
    assert.ok(!result.body.includes(code));
  }
  for (const [path, accept] of [["/", "application/json"], ["/session", "text/html"], ["/app.js", "*/*"]]) {
    const result = await getWithHeaders(`${origin}${path}`, { ...headers, Accept: accept });
    assert.equal(result.status, 403);
    assert.deepEqual(JSON.parse(result.body), { code: "FORBIDDEN_ORIGIN" });
  }
  const phone = browser(origin);
  const pairing = { code, label: "Tablet" };
  const denied = await phone.request("POST", "/pair", pairing, { Origin: "https://outside.example", "X-Forwarded-Host": headers.Host });
  assert.deepEqual(denied, { status: 403, body: { code: "FORBIDDEN_ORIGIN" } });
  assert.equal((await phone.request("GET", "/session")).status, 401);
  const direct = await fetch(origin, { headers: { Accept: "text/html" } });
  assert.equal(await direct.text(), "<p>ok</p>");
  assert.equal((await phone.request("POST", "/pair", pairing, { Origin: origin })).status, 200);
});

test("remote projects, unregistered sessions and transport guards stay restricted", async (t) => {
  const { phone, page, conversation, origin, server } = await setup(t);

  await assert.rejects(phone.call("session/catalog", { projectId: "g-r" }), { code: "NOT_FOUND" });
  await assert.rejects(conversation("s-ssh"), { code: "NOT_FOUND" });
  await assert.rejects(conversation("s-ungrouped"), { code: "NOT_FOUND" });
  assert.equal((await conversation("s-b1")).session.id, "s-b1");

  // Missing CSRF, foreign Origin and a wrong Host are rejected.
  assert.equal((await page.request("POST", "/logout", {}, { "X-CSRF-Token": "" })).body.code, "CSRF");
  assert.equal((await page.request("GET", "/session", null, { Origin: "http://evil.example" })).body.code, "FORBIDDEN_ORIGIN");
  // fetch() refuses to send a custom Host, so use a raw request for rebinding.
  assert.equal((await getWithHeaders(`${origin}/session`, { Host: "evil.example" })).status, 403);
  assert.equal(server.devices().length, 1);

  // A wrong code burns attempts and then closes pairing.
  server.issueCode();
  const stranger = browser(origin);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await stranger.request("POST", "/pair", { code: "000000x", label: "x" })).body.code, "PAIRING_FAILED");
  }
  assert.equal(server.code(), null);
  assert.equal((await stranger.request("POST", "/pair", { code: "123456", label: "x" })).body.code, "PAIRING_CLOSED");
  assert.equal((await stranger.request("POST", "/pair", { code: "1".repeat(5000) })).body.code, "PAYLOAD_TOO_LARGE");

  // Stopping signs every device out.
  await server.stop();
  await server.start("127.0.0.1", 0);
  assert.equal(server.devices().length, 0);
});

test("a paired device sees newly added projects and distinguishes duplicate names without paths", async (t) => {
  const { phone, ids, groups } = await setup(t);
  assert.deepEqual(await ids("project/catalog"), ["g-a", "g-b"]);
  groups.push({ id: "g-a2", name: "Alpha", primaryPath: "/elsewhere/clone/a", roots: [{ path: "/elsewhere/clone/a", name: "a", position: 0 }], pinned: false, lastOpenedAt: 0, createdAt: 0, updatedAt: 0 });
  const projects = (await phone.call("project/catalog", {})).items;
  assert.deepEqual(projects.map(({ id, label }) => [id, label]), [["g-a", "Alpha · work"], ["g-b", "Beta"], ["g-a2", "Alpha · clone"]]);
  assert.deepEqual(await ids("session/catalog", { projectId: "g-a2" }), []);
});

test("pairing grants temporary conversations without a separate permission", async (t) => {
  const { phone, ids, calls, turns } = await setup(t);
  assert.deepEqual(await ids("session/catalog", { projectId: "__temporary__" }), ["s-tmp"]);
  const { session } = await phone.call("session/create", {});
  assert.equal(calls.find(([c]) => c === "create")[1][0].projectPath ?? null, null, "no project is inherited");
  await send(phone, session.id, "hello");
  assert.equal(turns[0].params.sessionId, session.id);
});

test("pairing codes expire and exactly one redemption creates a device", async (t) => {
  let time = Date.now();
  const { server, origin } = await setup(t, { now: () => time });
  const expired = server.issueCode();
  time = expired.expiresAt;
  assert.equal((await browser(origin).request("POST", "/pair", { code: expired.value })).body.code, "PAIRING_CLOSED");

  const { value: code } = server.issueCode();
  const redeem = () => fetch(`${origin}/pair`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }),
  });
  const responses = await Promise.all([redeem(), redeem()]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 403]);
  const accepted = responses.find((response) => response.ok);
  const [cookie] = accepted.headers.getSetCookie();
  assert.match(cookie, /^pi_lan=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  assert.equal(responses.find((response) => !response.ok).headers.getSetCookie().length, 0);
  assert.equal(server.devices().length, 2);
});

test("removing a device closes its connection and discards in-flight results", { timeout: 10_000 }, async (t) => {
  const { phone, connect, page, server, host } = await setup(t);
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const call = host.call.bind(host);
  t.mock.method(host, "call", async (method, params) => {
    if (method === "session.get") {
      reading.resolve();
      await release.promise;
    }
    return call(method, params);
  });
  const inFlight = assert.rejects(phone.call("session/conversation", { sessionId: "s-tmp" }));
  await reading.promise;
  server.revoke(server.devices()[0].id);
  release.resolve();
  await inFlight;
  assert.equal(phone.state, "disconnected");
  await assert.rejects(connect());
  assert.equal((await page.request("GET", "/session")).status, 401);
});

test("direct pairing respects the device limit without disconnecting other devices", async (t) => {
  const { server, origin, phone } = await setup(t);
  for (let index = 1; index < 16; index += 1) {
    const { value: code } = server.issueCode();
    assert.equal((await browser(origin).request("POST", "/pair", { code, label: `Device ${index}` })).status, 200);
  }
  const { value: code } = server.issueCode();
  const next = browser(origin);
  assert.deepEqual(await next.request("POST", "/pair", { code }), { status: 429, body: { code: "RATE_LIMITED" } });
  assert.equal((await next.request("GET", "/session")).status, 401);
  server.revoke(server.devices()[1].id);
  assert.equal((await next.request("POST", "/pair", { code })).status, 200);
  assert.equal((await phone.call("project/catalog", {})).items.length, 2);
  assert.equal(server.devices().length, 16);
});

test("the recent list spans every visible scope, lifts running work and names each project", async (t) => {
  const { phone, ids, conversation, activeTurns, meta } = await setup(t);
  activeTurns.set("s-plan", "turn-plan");

  const recent = (await phone.call("session/catalog", {})).items;
  // Running first, then most recent; SSH and unregistered sessions stay hidden.
  assert.deepEqual(recent.map((s) => [s.id, s.projectLabel]), [["s-plan", "Alpha"], ["s-tmp", null], ["s-b1", "Beta"], ["s-a1", "Alpha"]]);
  assert.equal(recent[0].status, "running");

  // Title search works across projects.
  assert.deepEqual(await ids("session/catalog", { query: "login" }), ["s-a1"]);
  // The conversation names its project, so a deep link still shows where it lives.
  assert.equal((await conversation("s-b1")).session.projectLabel, "Beta");

  // Sessions of an archived project drop out of the recent list, not out of their project.
  const beta = (await phone.call("project/catalog", {})).items.find((p) => p.id === "g-b");
  await phone.call("project/organize", { projectId: "g-b", revision: beta.revision, archived: true });
  assert.ok(meta.projectMeta["/work/b"].archived);
  assert.deepEqual(await ids("session/catalog"), ["s-plan", "s-tmp", "s-a1"]);
  assert.deepEqual(await ids("session/catalog", { projectId: "g-b" }), ["s-b1"]);
  await assert.rejects(ids("session/catalog", { projectId: "nope" }), { code: "NOT_FOUND" });
});

/** Work waiting behind the queue, with no active turn. */
function holdQueue(t, bridge) {
  const queued = t.mock.method(bridge.queue, "list", () => [{ id: "queued-turn", content: "next" }]);
  return () => queued.mock.restore();
}

test("a paired browser can switch only to configured chat models in an idle local session", async (t) => {
  const { phone, conversation, bridge, activeTurns, sessions, calls } = await setup(t);
  const models = () => phone.call("session/models", { sessionId: "s-a1" });
  const select = (choice, sessionId = "s-a1") => phone.call("session/selectModel", { sessionId, ...choice });
  const catalog = await models();
  assert.deepEqual(catalog.items, [
    { providerId: "local-ai", modelId: "swift-chat", label: "Swift", providerLabel: "Local AI" },
    { providerId: "local-ai", modelId: "steady-chat", label: "Steady", providerLabel: "Local AI" },
  ]);
  assert.equal(catalog.selected, null);
  const choose = { providerId: "local-ai", modelId: "steady-chat", revision: catalog.revision };
  await assert.rejects(select({ ...choose, mode: "plan" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(select({ ...choose, modelId: "unconfigured-chat" }), { code: "MODEL_UNAVAILABLE" });
  await assert.rejects(select(choose, "s-plan"), { code: "READ_ONLY" });
  await assert.rejects(select(choose, "s-ssh"), { code: "NOT_FOUND" });
  activeTurns.set("s-a1", "active-turn");
  await assert.rejects(select(choose), { code: "MODEL_BUSY" });
  activeTurns.delete("s-a1");
  const release = holdQueue(t, bridge);
  await assert.rejects(select(choose), { code: "MODEL_BUSY" });
  release();

  await select(choose);
  assert.equal((await conversation("s-a1")).modelLabel, "steady-chat");
  assert.deepEqual((await models()).selected, { providerId: "local-ai", modelId: "steady-chat" });
  await assert.rejects(select({ ...choose, modelId: "swift-chat" }), { code: "CONFLICT" });
  assert.equal(calls.filter(([channel]) => channel === "configure").length, 1);
  assert.equal(sessions.find(({ id }) => id === "s-a1").mode, "agent");
  assert.equal(sessions.find(({ id }) => id === "s-tmp").modelId, undefined);
});

test("choosing a model or reasoning level waits for the session lock and leaves it free", { timeout: 10_000 }, async (t) => {
  const { phone, conversation, workspaceDeps, calls } = await setup(t);
  const configured = () => calls.filter(([channel]) => channel === "configure").length;
  const lockIsFree = async () => (await workspaceDeps.acquireSessionOperation("s-a1"))();

  const { revision } = await phone.call("session/models", { sessionId: "s-a1" });
  const release = await workspaceDeps.acquireSessionOperation("s-a1");
  const selecting = phone.call("session/selectModel", { sessionId: "s-a1", providerId: "local-ai", modelId: "steady-chat", revision });
  await conversation("s-a1");
  assert.equal(configured(), 0, "another operation on the session goes first");
  release();
  await selecting;
  await lockIsFree();

  const { thinking } = await conversation("s-a1");
  await phone.call("session/selectThinking", { sessionId: "s-a1", level: "high", revision: thinking.revision });
  await lockIsFree();
  assert.equal(configured(), 2);

  // Desktop's own channel still takes the lock itself.
  const held = await workspaceDeps.acquireSessionOperation("s-a1");
  const configuring = workspaceDeps.invoke("configure", ["s-a1", { mode: "agent", providerId: "local-ai", modelId: "swift-chat" }]);
  await conversation("s-a1");
  assert.equal(configured(), 2);
  held();
  await configuring;
  assert.equal((await conversation("s-a1")).modelLabel, "swift-chat");
});

test("a paired browser can choose the reasoning level the current model accepts", async (t) => {
  const { phone, conversation, bridge, activeTurns, calls } = await setup(t);
  const read = async () => (await conversation("s-a1")).thinking;
  const select = (choice, sessionId = "s-a1") => phone.call("session/selectThinking", { sessionId, ...choice });

  // An unpinned session shows the saved default model's ladder and default.
  const initial = await read();
  assert.deepEqual([initial.level, initial.levels], ["medium", ["omit", "low", "medium", "high"]]);
  assert.equal((await conversation("s-plan")).thinking, undefined);
  const choose = { level: "high", revision: initial.revision };
  await assert.rejects(select({ ...choose, permissionMode: "auto" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(select({ ...choose, level: "turbo" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(select({ ...choose, level: "max" }), { code: "THINKING_UNAVAILABLE" });
  await assert.rejects(select(choose, "s-plan"), { code: "READ_ONLY" });
  activeTurns.set("s-a1", "active-turn");
  await assert.rejects(select(choose), { code: "THINKING_BUSY" });
  activeTurns.delete("s-a1");
  const release = holdQueue(t, bridge);
  await assert.rejects(select(choose), { code: "THINKING_BUSY" });
  release();
  assert.equal(calls.filter(([channel]) => channel === "configure").length, 0);

  // The level is saved with the model it was chosen for, behind the Host's guard.
  await select(choose);
  assert.deepEqual(calls.find(([channel]) => channel === "configure")[1], ["s-a1", {
    mode: "agent", providerId: "local-ai", modelId: "steady-chat", thinkingLevel: "high",
    expectedAgentModel: { projectPath: "/work/a", providerId: null, modelId: null },
  }]);
  const saved = await read();
  assert.equal(saved.level, "high");
  assert.equal((await conversation("s-a1")).modelLabel, "steady-chat");

  // Moving to a model without reasoning control retires the earlier choice.
  const { revision } = await phone.call("session/models", { sessionId: "s-a1" });
  await phone.call("session/selectModel", { sessionId: "s-a1", providerId: "local-ai", modelId: "swift-chat", revision });
  assert.deepEqual(await read(), { level: "off", levels: ["off"], revision: (await read()).revision });
  await assert.rejects(select({ level: "low", revision: saved.revision }), { code: "CONFLICT" });
});
