import assert from "node:assert/strict";
import test from "node:test";
import { browser, createLanServer, desktop } from "./helpers/lan-webui-fixture.mjs";

const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
const { IPC } = await import("@pi-desktop/shared");

const sessionPath = "/v1/sessions/s-a1";
const approvalPath = (id) => `${sessionPath}/tool-approvals/${id}`;

async function setup(t) {
  const fixture = desktop();
  const server = createLanServer({ handler: fixture.workspace, assets: new Map() });
  const { port } = await server.start("127.0.0.1", 0);
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await server.stop();
    fixture.workspace.dispose();
  });
  async function pair(label) {
    const client = browser(origin);
    const { value: code } = server.issueCode();
    assert.equal((await client.request("POST", "/pair", { code, label })).status, 200);
    return { client, id: (await client.signIn()).body.access.deviceId };
  }
  return { ...fixture, server, pair, origin };
}

test("pairing lets a browser allow once and deny live tool requests from its own turn", async (t) => {
  const { pair, origin, activeTurns, requestToolPermission, decisions, turns } = await setup(t);
  const { client: phone } = await pair("Phone");
  const { client: other } = await pair("Tablet");
  assert.equal((await phone.request("POST", `${sessionPath}/turns`, { text: "Check project files" })).status, 200);
  const turnId = activeTurns.get("s-a1");
  const requestId = requestToolPermission("s-a1");
  const decision = { turnId, decision: "allow-once" };

  const chat = (await phone.request("GET", sessionPath)).body;
  assert.equal(chat.waiting, "approval");
  assert.deepEqual(chat.toolApproval, { requestId, turnId, toolName: "Bash" });
  assert.doesNotMatch(JSON.stringify(chat), /fixture-secret|fixture only|\/private\/workspace/);
  assert.equal((await other.request("GET", sessionPath)).body.toolApproval, null);
  assert.equal((await other.request("POST", approvalPath(requestId), decision)).status, 409);
  assert.equal((await phone.request("POST", `/v1/sessions/s-tmp/tool-approvals/${requestId}`, decision)).status, 409);
  assert.equal((await phone.request("POST", approvalPath(requestId), { ...decision, turnId: "stale-turn" })).status, 409);
  assert.equal((await phone.request("POST", approvalPath(requestId), { ...decision, decision: "allow-session" })).status, 400);
  assert.equal((await phone.request("POST", approvalPath(requestId), { ...decision, permissionMode: "auto" })).status, 400);
  assert.equal((await phone.request("POST", approvalPath(requestId), decision, { "X-CSRF-Token": "" })).body.code, "CSRF");
  assert.equal((await browser(origin).request("POST", approvalPath(requestId), decision)).status, 401);
  assert.deepEqual(decisions, []);
  assert.deepEqual(turns[0].principal.roles, ["viewer", "controller"], "approval does not widen turn admission");

  const retryKey = { "Idempotency-Key": "approve-fixture-1" };
  assert.equal((await phone.request("POST", approvalPath(requestId), decision, retryKey)).status, 200);
  assert.equal((await phone.request("POST", approvalPath(requestId), decision, retryKey)).status, 200);
  assert.equal((await phone.request("POST", approvalPath(requestId), { ...decision, decision: "deny" }, retryKey)).status, 409);
  assert.equal((await phone.request("POST", approvalPath(requestId), decision)).status, 409);
  assert.equal((await phone.request("GET", sessionPath)).body.waiting, null);

  const deniedId = requestToolPermission("s-a1", "Write");
  assert.equal((await phone.request("POST", approvalPath(deniedId), { turnId, decision: "deny" })).status, 200);
  assert.deepEqual(decisions, [{ requestId, decision: "allow-once" }, { requestId: deniedId, decision: "deny" }]);
});

test("a Desktop switch to PTC invalidates phone approvals and model selection without changing mode", async (t) => {
  const { pair, sessions, activeTurns, requestToolPermission, decisions, calls, turns } = await setup(t);
  const { client } = await pair("Phone");
  const { revision } = (await client.request("GET", `${sessionPath}/models`)).body;
  const choose = { providerId: "local-ai", modelId: "steady-chat", revision };
  const session = sessions.find(({ id }) => id === "s-a1");
  session.mode = "ptc";
  assert.equal((await client.request("POST", `${sessionPath}/turns`, { text: "Hello" })).body.code, "READ_ONLY");
  assert.equal((await client.request("POST", `${sessionPath}/model`, choose)).body.code, "READ_ONLY");
  assert.equal(session.mode, "ptc");
  assert.equal(calls.some(([channel]) => channel === "configure"), false);
  assert.deepEqual(turns, []);
  session.mode = "agent";
  assert.equal((await client.request("POST", `${sessionPath}/turns`, { text: "Inspect" })).status, 200);
  const turnId = activeTurns.get("s-a1");
  const requestId = requestToolPermission("s-a1");
  assert.equal((await client.request("GET", sessionPath)).body.toolApproval.requestId, requestId);
  session.mode = "ptc";
  const chat = (await client.request("GET", sessionPath)).body;
  assert.equal(chat.session.readOnly, true);
  assert.equal(chat.session.readOnlyReason, "ptc");
  assert.equal(chat.canSelectModel, false);
  assert.equal(chat.toolApproval, null);
  assert.equal((await client.request("POST", approvalPath(requestId), { turnId, decision: "allow-once" })).status, 409);
  assert.deepEqual(decisions, []);
});

test("disabling tool approvals and ending a turn make a stale card inert", async (t) => {
  const { pair, server, activeTurns, decisions, requestToolPermission } = await setup(t);
  const { client, id } = await pair("Phone");
  await client.request("POST", `${sessionPath}/turns`, { text: "Check project files" });
  const turnId = activeTurns.get("s-a1");
  const requestId = requestToolPermission("s-a1", "Edit");
  assert.equal((await client.request("GET", sessionPath)).body.toolApproval.requestId, requestId);
  server.setRoles(id, ["controller"]);
  const chat = (await client.request("GET", sessionPath)).body;
  assert.equal(chat.waiting, "approval");
  assert.equal(chat.toolApproval, null, "Desktop can still decide");
  assert.equal((await client.request("POST", approvalPath(requestId), { turnId, decision: "allow-once" })).status, 403);
  server.setRoles(id, ["controller", "approver"]);
  activeTurns.delete("s-a1");
  assert.equal((await client.request("GET", sessionPath)).body.toolApproval, null);
  assert.equal((await client.request("POST", approvalPath(requestId), { turnId, decision: "allow-once" })).status, 409);
  const next = await client.request("POST", `${sessionPath}/turns`, { text: "Check again" });
  assert.equal(next.status, 200);
  requestToolPermission("s-a1", "Computer");
  assert.equal((await client.request("GET", sessionPath)).body.toolApproval, null, "native tools stay on Desktop");
  server.revoke(id);
  assert.equal((await client.request("POST", approvalPath(requestId), { turnId, decision: "deny" })).status, 401);
  assert.deepEqual(decisions, []);
});

test("revoking approval while the Host reads a pending request prevents dispatch", async (t) => {
  const { pair, server, activeTurns, decisions, requestToolPermission, workspaceDeps } = await setup(t);
  const { client, id } = await pair("Phone");
  assert.equal((await client.request("POST", `${sessionPath}/turns`, { text: "Check project files" })).status, 200);
  const turnId = activeTurns.get("s-a1");
  const requestId = requestToolPermission("s-a1");
  const read = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const bridge = workspaceDeps.getBridge();
  const pending = bridge.pendingInteractiveRequests.bind(bridge);
  t.mock.method(bridge, "pendingInteractiveRequests", async (sessionId) => {
    const snapshot = await pending(sessionId);
    read.resolve();
    await resume.promise;
    return snapshot;
  });
  const response = client.request("POST", approvalPath(requestId), { turnId, decision: "allow-once" });
  await read.promise;
  server.setRoles(id, ["controller"]);
  resume.resolve();
  assert.deepEqual(await response, { status: 403, body: { code: "TOOL_APPROVAL_DISABLED" } });
  assert.deepEqual(decisions, []);
});

test("revoking a device before its send is admitted keeps the turn from starting", { timeout: 5_000 }, async (t) => {
  const { pair, server, turns, workspaceDeps } = await setup(t);
  const { client, id } = await pair("Phone");
  const host = workspaceDeps.getHost();
  const read = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const call = host.call.bind(host);
  t.mock.method(host, "call", async (method, params) => {
    if (method === "session.list") {
      read.resolve();
      await resume.promise;
    }
    return call(method, params);
  });

  const sending = client.request("POST", `${sessionPath}/turns`, { text: "Check project files" });
  await read.promise;
  server.revoke(id);
  resume.resolve();
  assert.equal((await sending).status, 401);
  assert.deepEqual(turns, []);
});

test("a paired browser submits and queues a turn under the Desktop permission policy", { timeout: 5_000 }, async (t) => {
  const { pair, sessions, workspaceDeps } = await setup(t);
  const { client } = await pair("Phone");
  const session = sessions.find(({ id }) => id === "s-a1");
  session.permissionMode = "auto";
  const host = workspaceDeps.getHost();
  const queued = [];
  const prompts = [];
  const drained = Promise.withResolvers();
  const rpc = {
    async call(method, params) {
      if (method === "session.queuePush") {
        queued.push(params);
        return {};
      }
      if (method === "session.queueRemove") return { removed: true };
      if (method === "session.queueList") return { entries: [] };
      return host.call(method, params);
    },
  };
  const { agentHost } = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => rpc,
    log: () => {},
    async invoke(channel, [request]) {
      assert.equal(channel, IPC.invoke.agentPrompt);
      prompts.push(request);
      if (prompts.length === 2) drained.resolve(request);
      return { turnId: `runtime-${prompts.length}` };
    },
  });
  workspaceDeps.getBridge().agentHost = agentHost;

  const turnPath = `${sessionPath}/turns`;
  const started = await client.request("POST", turnPath, { text: "Check project files", permissionMode: "ask" });
  assert.equal(started.status, 200);
  assert.equal(prompts[0].permissionMode, "auto", "only the Desktop policy determines the ceiling");
  const followUp = await client.request("POST", turnPath, { text: "Check tests too", queue: true });
  assert.equal(followUp.status, 200);
  assert.equal(queued[0].permissionCeiling, "auto");

  session.permissionMode = "ask";
  agentHost.endTurn("s-a1", started.body.id, "completed");
  const delivered = await drained.promise;
  assert.equal(delivered.content, "Check tests too", "a Desktop mode change keeps the queued message");
  assert.equal(delivered.permissionMode, "auto", "Host-core applies the live session mode under the ceiling");
});
