import assert from "node:assert/strict";
import test from "node:test";
import { send, webui } from "./helpers/lan-webui-fixture.mjs";

const conversation = (client, sessionId = "s-a1") => client.call("session/conversation", { sessionId });
const respond = (client, approvalId, decision) => client.call("approval/respond", { approvalId, decision, context: { requestId: approvalId } });

test("a browser sees and decides live tool requests from its own turn", async (t) => {
  const { pair, activeTurns, requestToolPermission, decisions, turns } = await webui(t);
  const paired = await pair("Phone");
  const phone = await paired.connect();
  const other = await (await pair("Tablet")).connect();
  await send(phone, "s-a1", "Check project files");
  const turnId = activeTurns.get("s-a1");
  const requestId = requestToolPermission("s-a1");

  const chat = await conversation(phone);
  assert.equal(chat.waiting, "approval");
  assert.deepEqual(chat.toolApproval, { requestId, turnId, toolName: "Bash" });
  assert.doesNotMatch(JSON.stringify(chat), /fixture-secret|fixture only|\/private\/workspace/);
  assert.equal((await conversation(other)).toolApproval, null, "another device has no card for it");
  const { subject, roles, pairedDevice } = turns[0].principal;
  assert.deepEqual([subject, roles, pairedDevice], [`lan:${paired.id}`, ["owner"], true]);

  assert.equal((await respond(phone, requestId, "allow-once")).alreadyResolved, false);
  assert.equal((await respond(phone, requestId, "deny")).alreadyResolved, true, "the first answer stands");
  assert.equal((await conversation(phone)).waiting, null);
  const deniedId = requestToolPermission("s-a1", "Write");
  await respond(phone, deniedId, "deny");
  assert.deepEqual(decisions.map(({ requestId: id, decision }) => [id, decision]), [[requestId, "allow-once"], [deniedId, "deny"]]);

  requestToolPermission("s-a1", "Computer");
  assert.equal((await conversation(phone)).toolApproval, null, "native tools stay on Desktop");
});

test("a Desktop switch to PTC withdraws the phone's card and model selection", async (t) => {
  const { pair, sessions, calls, requestToolPermission } = await webui(t);
  const phone = await (await pair()).connect();
  const { revision } = await phone.call("session/models", { sessionId: "s-a1" });
  await send(phone, "s-a1", "Inspect");
  const requestId = requestToolPermission("s-a1");
  assert.equal((await conversation(phone)).toolApproval.requestId, requestId);
  const session = sessions.find(({ id }) => id === "s-a1");
  session.mode = "ptc";
  const chat = await conversation(phone);
  assert.equal(chat.session.readOnly, true);
  assert.equal(chat.session.readOnlyReason, "ptc");
  assert.equal(chat.canSelectModel, false);
  assert.equal(chat.toolApproval, null);
  await assert.rejects(phone.call("session/selectModel", { sessionId: "s-a1", providerId: "local-ai", modelId: "steady-chat", revision }), { code: "READ_ONLY" });
  assert.equal(session.mode, "ptc");
  assert.equal(calls.some(([channel]) => channel === "configure"), false);
});

test("lowering a device or ending its turn makes a stale card inert", async (t) => {
  const { pair, server, decisions, requestToolPermission, endTurn } = await webui(t);
  const { id, connect } = await pair();
  let phone = await connect();
  await send(phone, "s-a1", "Check project files");
  const requestId = requestToolPermission("s-a1", "Edit");
  assert.equal((await conversation(phone)).toolApproval.requestId, requestId);

  server.setRoles(id, ["controller"]);
  phone = await connect();
  const chat = await conversation(phone);
  assert.equal(chat.waiting, "approval");
  assert.equal(chat.toolApproval, null, "Desktop can still decide");
  await assert.rejects(respond(phone, requestId, "allow-once"), { code: "FORBIDDEN" });

  server.setRoles(id, ["controller", "approver"]);
  phone = await connect();
  assert.equal((await conversation(phone)).toolApproval.requestId, requestId);
  endTurn("s-a1");
  assert.equal((await conversation(phone)).toolApproval, null);
  await respond(phone, requestId, "allow-once").catch(() => undefined);
  assert.deepEqual(decisions, [], "an ended turn runs no tool");
  server.revoke(id);
  await assert.rejects(respond(phone, requestId, "deny"));
  assert.deepEqual(decisions, []);
});

test("revoking a device before its send is admitted keeps the turn from starting", { timeout: 5_000 }, async (t) => {
  const { pair, server, prompts, host } = await webui(t);
  const { id, connect } = await pair();
  const phone = await connect();
  const read = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.after(() => resume.resolve());
  const call = host.call.bind(host);
  t.mock.method(host, "call", async (method, params) => {
    if (method === "session.list") {
      read.resolve();
      await resume.promise;
    }
    return call(method, params);
  });

  const sending = assert.rejects(send(phone, "s-a1", "Check project files"));
  await read.promise;
  server.revoke(id);
  await sending;
  resume.resolve();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(prompts, []);
});

test("a queued phone turn keeps its ceiling and follows a later Desktop mode change", { timeout: 5_000 }, async (t) => {
  const { pair, sessions, host, prompts, endTurn } = await webui(t);
  const phone = await (await pair()).connect();
  const session = sessions.find(({ id }) => id === "s-a1");
  session.permissionMode = "auto";
  const queued = [];
  const call = host.call.bind(host);
  t.mock.method(host, "call", async (method, params) => {
    if (method === "session.queuePush") queued.push(params);
    return call(method, params);
  });
  await send(phone, "s-a1", "Check project files");
  assert.equal(prompts[0].permissionMode, "auto", "only the Desktop policy determines the ceiling");
  await send(phone, "s-a1", "Check tests too", { queue: true });
  assert.equal(queued[0].permissionCeiling, "auto");

  session.permissionMode = "ask";
  endTurn("s-a1");
  while (prompts.length < 2) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prompts[1].content, "Check tests too", "a Desktop mode change keeps the queued message");
  assert.equal(prompts[1].permissionMode, "auto", "Host-core applies the live session mode under the ceiling");
});
