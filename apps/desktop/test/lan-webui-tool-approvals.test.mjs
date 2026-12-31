import assert from "node:assert/strict";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
import { send, webui } from "./helpers/lan-webui-fixture.mjs";

const conversation = (client, sessionId = "s-a1") => client.call("session/conversation", { sessionId });
const respond = (client, approvalId, decision) => client.call("approval/respond", { approvalId, decision, context: { requestId: approvalId } });

test("a device that may approve sees what a tool would do and decides it, whoever started the turn", async (t) => {
  const { pair, activeTurns, requestToolPermission, decisions, turns } = await webui(t);
  const paired = await pair("Phone");
  const phone = await paired.connect();
  const other = await (await pair("Tablet")).connect();
  await send(phone, "s-a1", "Check project files");
  const turnId = activeTurns.get("s-a1");
  const requestId = requestToolPermission("s-a1");

  const chat = await conversation(phone);
  assert.equal(chat.waiting, "approval");
  assert.deepEqual(chat.toolApproval, {
    requestId, turnId, toolName: "Bash", risk: "high", reason: "Runs a shell command in your workspace", more: 0,
    details: [{ name: "command", text: "fixture only" }, { name: "path", text: "/private/workspace/file" }, { name: "content", text: "fixture-secret" }],
  });
  assert.equal((await conversation(other)).toolApproval.requestId, requestId);
  const { subject, roles, pairedDevice } = turns[0].principal;
  assert.deepEqual([subject, roles, pairedDevice], [`lan:${paired.id}`, ["owner"], true]);

  assert.equal((await respond(other, requestId, "allow-once")).alreadyResolved, false);
  assert.equal((await respond(phone, requestId, "deny")).alreadyResolved, true, "the first answer stands");
  assert.equal((await conversation(phone)).waiting, null);
  const first = requestToolPermission("s-a1", "Write");
  const second = requestToolPermission("s-a1", "Computer");
  const { toolApproval } = await conversation(phone);
  assert.deepEqual([toolApproval.requestId, toolApproval.more], [first, 1], "the oldest request comes first");
  await respond(phone, first, "deny");
  assert.equal((await conversation(phone)).toolApproval.toolName, "Computer", "every tool can be decided");
  await respond(phone, second, "deny");
  assert.deepEqual(decisions.map(({ requestId: id, decision }) => [id, decision]), [[requestId, "allow-once"], [first, "deny"], [second, "deny"]]);

  // A turn started on Desktop.
  activeTurns.set("s-b1", "desktop-turn");
  const desktops = requestToolPermission("s-b1");
  assert.equal((await conversation(phone, "s-b1")).toolApproval.requestId, desktops);
});

test("a question can be answered, and is shown only to a device that may answer", async (t) => {
  const { pair, activeTurns, ask, answers } = await webui(t);
  const phone = await (await pair()).connect();
  const viewer = await (await pair("Wall display", ["viewer"])).connect();
  activeTurns.set("s-a1", "desktop-turn");
  const inputId = ask("s-a1", [
    { question: "Which database?", options: [{ label: "SQLite", description: "One file" }, "Postgres"] },
    { question: "Anything else?", options: [], multiSelect: true },
  ]);
  const chat = await conversation(phone);
  assert.equal(chat.waiting, "input");
  assert.deepEqual(chat.input, { inputId, questions: [
    { question: "Which database?", options: [{ label: "SQLite", description: "One file" }, { label: "Postgres" }], multiSelect: false },
    { question: "Anything else?", options: [], multiSelect: true },
  ] });
  const seen = await conversation(viewer);
  assert.deepEqual([seen.waiting, seen.input], ["input", null]);
  await phone.call("input/respond", { inputId, answers: [["SQLite"], null], context: { requestId: "r" } });
  assert.deepEqual(answers.map(({ answers: given }) => given), [[["SQLite"], null]]);
  assert.equal((await conversation(phone)).waiting, null);
});

test("a plan can be read and approved from a device that may approve", async (t) => {
  const { pair, propose, decisions } = await webui(t);
  const phone = await (await pair()).connect();
  const operator = await (await pair("Tablet", ["controller"])).connect();
  const approvalId = propose("s-plan");
  const chat = await conversation(phone, "s-plan");
  assert.deepEqual([chat.session.mode, chat.session.readOnly, chat.waiting], ["plan", false, "approval"]);
  assert.deepEqual(chat.proposal, {
    approvalId, kind: "plan", title: "Add login", question: "Start with this?", markdown: "# Steps\n\n1. Write the test",
    permissionModes: ["ask", "accept-edits", "auto"],
  });
  assert.equal((await conversation(operator, "s-plan")).proposal, null);
  await phone.call("approval/respond", { approvalId, decision: "approve", permissionMode: "accept-edits", context: { requestId: "r" } });
  assert.deepEqual(decisions.map(({ action, targetPermissionMode }) => [action, targetPermissionMode]), [["approve", "accept-edits"]]);
  assert.equal((await conversation(phone, "s-plan")).proposal, null);
});

test("an expert's result can be confirmed from a device that may approve", async (t) => {
  const { pair, sessions, confirmations, handlers } = await webui(t);
  const phone = await (await pair()).connect();
  const operator = await (await pair("Tablet", ["controller"])).connect();
  sessions.find(({ id }) => id === "s-a1").expert = { pluginId: "acme.rust", expertId: "reviewer" };
  const shown = { confirmationId: "ec-1", sessionId: "s-a1", title: "Ship it?", summary: "All checks passed", expertLabel: "Reviewer", actions: [{ id: "ship", label: "Ship", variant: "primary" }] };
  confirmations.push({ ...shown, status: "pending", turnId: "t", pluginId: "acme.rust" });
  const received = [];
  handlers.set({ [IPC.invoke.expertsConfirmResolve]: async (input) => { confirmations.length = 0; return { confirmation: input }; } }, received);
  const chat = await conversation(phone);
  assert.deepEqual([chat.session.mode, chat.session.readOnly, chat.waiting, chat.confirmation], ["expert", false, "approval", shown]);
  assert.equal((await conversation(operator)).confirmation, null);
  await phone.call("expert/confirmResolve", { confirmationId: "ec-1", sessionId: "s-a1", actionId: "ship" });
  assert.equal(received.length, 1);
  assert.deepEqual([(await conversation(phone)).confirmation, (await conversation(phone)).waiting], [null, null]);
});

test("a PTC conversation takes messages and decisions, but keeps its model", async (t) => {
  const { pair, sessions, calls, prompts, requestToolPermission } = await webui(t);
  const phone = await (await pair()).connect();
  const { revision } = await phone.call("session/models", { sessionId: "s-a1" });
  const session = sessions.find(({ id }) => id === "s-a1");
  session.mode = "ptc";
  await send(phone, "s-a1", "Inspect");
  assert.equal(prompts.length, 1);
  const requestId = requestToolPermission("s-a1");
  const chat = await conversation(phone);
  assert.deepEqual([chat.session.mode, chat.session.readOnly, chat.canSelectModel, chat.toolApproval.requestId], ["ptc", false, false, requestId]);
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
