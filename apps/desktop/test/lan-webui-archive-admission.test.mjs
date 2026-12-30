import assert from "node:assert/strict";
import test from "node:test";
import { send, webui } from "./helpers/lan-webui-fixture.mjs";

/** A paired phone over the real listener, RACP server and Agent Host. */
async function setup(t) {
  const fixture = await webui(t);
  fixture.sessions.push({ id: "s-a2", title: "Second chat", projectPath: "/work/a", mode: "agent", updatedAt: "2026-11-04" });
  const phone = await (await fixture.pair()).connect();
  const projectRevision = async (id, archived = false) =>
    (await phone.call("project/catalog", { archived })).items.find((project) => project.id === id).revision;
  const sessionIn = async (projectId, id, archived = false) =>
    (await phone.call("session/catalog", { projectId, archived })).items.find((session) => session.id === id);
  const archiveProject = async (projectId, archived = true) =>
    phone.call("project/organize", { projectId, revision: await projectRevision(projectId, !archived), archived });
  return { ...fixture, phone, sessionIn, archiveProject, conversation: (sessionId) => phone.call("session/conversation", { sessionId }) };
}

test("extended UNC sessions obey the registered folder's archive gate", async (t) => {
  const { groups, sessions, meta, phone, sessionIn, turns } = await setup(t);
  groups[0].primaryPath = "//?/UNC/NAS/Repo";
  groups[0].roots[0].path = "\\\\NAS\\Repo";
  sessions[0].projectPath = "\\\\?\\UNC\\NAS\\Repo\\";
  meta.projectMeta["//NAS/Repo"] = { archived: true };
  assert.equal((await sessionIn("g-a", "s-a1")).projectArchived, true);
  await assert.rejects(send(phone, "s-a1", "blocked"), { code: "ARCHIVED" });
  assert.equal(turns.length, 0);
});

test("an archived project keeps history readable but accepts no send or queue until restored", async (t) => {
  const { phone, turns, meta, sessionIn, archiveProject, conversation } = await setup(t);
  // A tab opened before the archive, and a child archived on its own.
  const before = await conversation("s-a1");
  assert.equal(before.session.projectArchived, false);
  const child = await sessionIn("g-a", "s-a2");
  await phone.call("session/organize", { sessionId: "s-a2", revision: child.revision, archived: true });
  await archiveProject("g-a");

  // History stays readable; the parent's archive is not the session's own flag.
  const archived = await conversation("s-a1");
  assert.deepEqual(archived.messages.items.map((message) => message.text), ["hello", "hi there", "Bash"]);
  assert.equal(archived.session.projectArchived, true);
  assert.equal(archived.session.archived, false);
  assert.equal(archived.session.revision, before.session.revision);
  assert.equal(archived.canSelectModel, false);
  assert.equal(meta.sessionMeta["s-a1"], undefined, "archive state is not copied to descendants");

  // A stale tab cannot send or queue.
  await assert.rejects(send(phone, "s-a1", "stale send"), { code: "ARCHIVED" });
  await assert.rejects(send(phone, "s-a1", "stale queue", { queue: true }), { code: "ARCHIVED" });
  assert.equal(turns.length, 0, "no turn was started");

  // Restoring the project reopens its children, not a separately archived one.
  await archiveProject("g-a", false);
  await send(phone, "s-a1", "after restore");
  assert.equal(turns.at(-1).params.input.text, "after restore");
  const stillArchived = await conversation("s-a2");
  assert.equal(stillArchived.session.archived, true);
  assert.equal(stillArchived.session.projectArchived, false);
  await assert.rejects(send(phone, "s-a2", "x"), { code: "ARCHIVED" });
  assert.equal(turns.length, 1);
});

test("web archive and send admission agree on order and never stop work", async (t) => {
  const { phone, bridge, activeTurns, endTurn, sessionIn, archiveProject, conversation } = await setup(t);

  // Queued work makes the project and the session busy.
  await send(phone, "s-a1", "running");
  await send(phone, "s-a1", "next", { queue: true });
  const running = activeTurns.get("s-a1");
  activeTurns.delete("s-a1");
  await assert.rejects(archiveProject("g-a"), { code: "BUSY" });
  const own = await sessionIn("g-a", "s-a1");
  await assert.rejects(phone.call("session/organize", { sessionId: "s-a1", revision: own.revision, archived: true }), { code: "BUSY" });
  const { queue: [queued, ...others] } = await conversation("s-a1");
  assert.deepEqual([queued.text, others.length], ["next", 0], "archive never cancels work");
  await phone.call("turn/cancel", { turnId: queued.id });
  activeTurns.set("s-a1", running);
  endTurn("s-a1");

  // A send already past its archive check holds off the archive...
  const start = bridge.agentHost.startTurn;
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  bridge.agentHost.startTurn = async (...args) => {
    reached.resolve();
    await release.promise;
    return start(...args);
  };
  const sending = send(phone, "s-a1", "in flight");
  await reached.promise;
  await assert.rejects(archiveProject("g-a"), { code: "BUSY" });
  release.resolve();
  await sending;
  bridge.agentHost.startTurn = start;

  // ...and stays busy while the admitted turn runs.
  assert.ok(activeTurns.has("s-a1"));
  await assert.rejects(archiveProject("g-a"), { code: "BUSY" });
  endTurn("s-a1");
  await archiveProject("g-a");
});

test("a phone turn the Host cannot hold to its permission ceiling is refused visibly", async (t) => {
  const { phone, bridge, activeTurns } = await setup(t);
  bridge.agentHost.startTurn = async () => {
    throw Object.assign(new Error("the Host could not enforce this turn's permission ceiling"), { errorCode: "PERMISSION_CEILING_UNAVAILABLE" });
  };
  await assert.rejects(send(phone, "s-a1", "hello"), { code: "PERMISSION_CEILING_UNAVAILABLE" });
  assert.equal(activeTurns.has("s-a1"), false);
});

test("shared roots follow the primary project for listing, admission and archive checks", async (t) => {
  const { phone, groups, activeTurns, sessionIn, archiveProject, conversation } = await setup(t);
  const [owner, borrower] = groups;
  borrower.roots.push({ ...owner.roots[0], position: 2 });
  for (let order = 0; order < 2; order++) {
    assert.equal((await sessionIn(owner.id, "s-a1"))?.projectId, owner.id);
    assert.equal(await sessionIn(borrower.id, "s-a1"), undefined);
    groups.reverse();
  }
  activeTurns.set("s-a1", "owner-turn");
  await archiveProject(borrower.id);
  await assert.rejects(archiveProject(owner.id), { code: "BUSY" });
  activeTurns.clear();
  await archiveProject(owner.id);
  await archiveProject(borrower.id, false);
  await assert.rejects(send(phone, "s-a1", "blocked"), { code: "ARCHIVED" });
  owner.roots.push({ ...borrower.roots[1], position: 1 });
  await assert.rejects(conversation("s-b1"), { code: "NOT_FOUND" });
});

test("a folder two projects share without an owner attributes no chats", async (t) => {
  const { groups, sessionIn, conversation } = await setup(t);
  const beta = groups.find((group) => group.id === "g-b");
  // `/work/b2` now belongs to two projects and to no primary owner, the state
  // the Host refuses to create with chats and older data can still hold.
  groups.push({
    id: "g-c", name: "Gamma", primaryPath: "/work/c", pinned: false, lastOpenedAt: 0, createdAt: 0, updatedAt: 0,
    roots: [{ path: "/work/c", name: "c", position: 0 }, { path: "/work/b2", name: "b2", position: 1 }],
  });
  assert.equal(await sessionIn(beta.id, "s-b1"), undefined);
  assert.equal(await sessionIn("g-c", "s-b1"), undefined);
  await assert.rejects(conversation("s-b1"), { code: "NOT_FOUND" });
});
