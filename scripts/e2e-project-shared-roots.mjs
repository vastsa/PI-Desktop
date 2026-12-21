#!/usr/bin/env node
/**
 * Shared secondary project roots — host-level acceptance scenarios S1-S6, S11.
 *
 * Every scenario drives the real `pi-desktop-host-core` binary over stdio
 * JSON-RPC on an isolated data directory and asserts on the persisted rows in
 * `pi.sqlite`. Nothing here starts Electron, a provider, or the network.
 *
 * Run with PI_SCRATCH_DIR and PI_DESKTOP_HOST_BIN pointing at a host binary
 * built from the PR head (`docs/project/e2e-project-shared-roots-design.md`).
 */
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

import { resolveHostBinary } from "./e2e/host.mjs";
import * as f from "./e2e/project-shared-roots.mjs";

const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, "PI_SCRATCH_DIR must point at an isolated scratch directory");
const binary = resolveHostBinary();

const scenarios = [];
function scenario(id, title, run) {
  scenarios.push({ id, title, run });
}

async function withHost(id, run) {
  const room = f.openScenario(scratch, id);
  const host = f.hostFor(binary, room.dataDir);
  let failure = null;
  try {
    await host.start();
    await run({ host, room, folders: room.folders });
  } catch (error) {
    error.message = id + ": " + error.message + "\n  data dir: " + room.dataDir;
    failure = error;
  }
  // Host.start() spawns the child before the handshake, so a failed start
  // still owns a process; always try to stop it.
  try {
    await host.stop();
  } catch (error) {
    if (!failure) failure = error;
  }
  if (!failure && process.env.KEEP_SCENARIO !== "1") f.removeScenario(room);
  if (failure) throw failure;
}

async function beginTurn(host, sessionId) {
  const response = await host.call("session.beginTurn", { sessionId });
  assert.ok(response?.turnId, "session.beginTurn returned no turn: " + JSON.stringify(response));
  return response.turnId;
}

/** Sessions of the project row whose stored path ends with `folder`. */
function sessionsUnder(snap, folder) {
  const ids = new Set(
    snap.projects.filter((row) => f.baseName(row.path) === folder).map((row) => row.id),
  );
  return snap.sessions
    .filter((row) => ids.has(row.project_id))
    .map((row) => row.id)
    .sort();
}

scenario("S1", "a shared secondary root joins the borrower without taking ownership", async () =>
  withHost("S1", async ({ host, room, folders }) => {
    const { owner, borrower } = await f.ownerAndBorrower(host, folders);
    const ownerMain = f.rootNamed(owner, "owner-main");
    const borrowerMain = f.rootNamed(borrower, "borrower-main");
    const ownerSession = await f.addSession(host, folders["owner-main"], "Owner chat");
    await f.addMemory(host, folders["owner-main"], "owner-path");
    await f.addTask(host, ownerMain, "Owner task");
    await f.addGroupInstructions(host, owner.id, "Owner instructions");
    await f.addGroupMemory(host, owner.id, "owner-group");

    const before = f.snapshot(room.dataDir);
    const ownerBefore = f.namedGroup(await f.listGroups(host), "Owner");

    const shared = await f.updateGroup(host, borrower.id, "Borrower", [
      borrowerMain,
      ownerMain,
    ]);
    assert.deepEqual(f.rootPaths(shared), [borrowerMain, ownerMain]);
    assert.equal(shared.primaryPath, borrowerMain, "the borrower keeps its own primary");

    const groups = await f.listGroups(host);
    const ownerAfter = f.namedGroup(groups, "Owner");
    const borrowerAfter = f.namedGroup(groups, "Borrower");
    assert.deepEqual(ownerAfter, ownerBefore, "adding a borrower changed the owner's group");
    assert.deepEqual(f.rootPaths(borrowerAfter), [borrowerMain, ownerMain]);
    assert.equal(borrowerAfter.primaryPath, borrowerMain);

    const context = await f.contextAt(host, ownerMain);
    assert.equal(
      context?.groupId,
      owner.id,
      "the shared folder's context must resolve to its primary owner: " + JSON.stringify(context),
    );
    assert.equal(context.instructions, "Owner instructions");
    assert.deepEqual(
      f.rootPaths(context).map((path) => f.baseName(path)),
      ["owner-main", "owner-private"],
      "the owner's context must carry its own roots only",
    );

    const after = f.snapshot(room.dataDir);
    assert.deepEqual(after.projects, before.projects, "sharing changed project rows");
    assert.deepEqual(after.sessions, before.sessions, "sharing changed session rows");
    assert.deepEqual(after.tasks, before.tasks, "sharing changed scheduled tasks");
    assert.deepEqual(
      f.kvRows(after, "projectMemory"),
      f.kvRows(before, "projectMemory"),
      "sharing changed path-scoped memory",
    );
    assert.deepEqual(
      f.kvRows(after, "projectGroupInstructions"),
      f.kvRows(before, "projectGroupInstructions"),
      "sharing changed group instructions",
    );
    assert.deepEqual(
      f.kvRows(after, "projectGroupMemory"),
      f.kvRows(before, "projectGroupMemory"),
      "sharing changed group memory",
    );
    assert.equal(
      f.kvRow(after, "projectGroups", owner.id).value_json,
      f.kvRow(before, "projectGroups", owner.id).value_json,
      "the owner's stored group record changed",
    );
    assert.notEqual(
      f.kvRow(after, "projectGroups", borrower.id).value_json,
      f.kvRow(before, "projectGroups", borrower.id).value_json,
      "the borrower's group record did not record the shared root",
    );

    const listed = await host.call("session.list", {});
    assert.ok(
      listed.sessions.some((entry) => entry.id === ownerSession.id),
      "the owner's chat vanished from session.list",
    );
  }),
);

scenario("S2a", "a standalone project's folder refuses to become an additional root", async () =>
  withHost("S2a", async ({ host, room, folders }) => {
    const ownerMain = folders["owner-main"];
    await f.addSession(host, ownerMain, "Standalone chat");
    const borrower = await f.createGroup(host, "Borrower", [folders["borrower-main"]]);
    const standalone = (await host.call("projects.list", {})).projects.find(
      (project) => f.baseName(project.path) === "owner-main",
    );
    assert.ok(standalone, "the standalone project row is missing");

    const before = f.snapshot(room.dataDir);
    const data = await f.refusal(
      () =>
        f.updateGroup(host, borrower.id, "Borrower", [
          folders["borrower-main"],
          ownerMain,
        ]),
      "S2a: adding a folder that is still its own project",
    );
    assert.equal(data.reason, "INDEPENDENT_OWNER");
    assert.equal(data.ownerName, standalone.name, "the refusal must name the owning project");
    f.assertSameSnapshot(before, f.snapshot(room.dataDir), "S2a refused edit");
  }),
);

scenario("S2b", "A folder shared without a primary owner needs a primary owner first", async () =>
  withHost("S2b", async ({ host, room, folders }) => {
    const shared = folders["empty"];
    const first = await f.createGroup(host, "First", [folders["owner-main"], shared]);
    await f.createGroup(host, "Second", [folders["borrower-main"], shared]);
    const third = await f.createGroup(host, "Third", [folders["third-main"]]);
    await f.addSession(host, shared, "Chat on an ownerless shared folder");

    const before = f.snapshot(room.dataDir);
    const claimed = await f.refusal(
      () => f.createGroup(host, "Fourth", [shared]),
      "S2b: claiming an ownerless shared folder as primary",
    );
    assert.equal(claimed.reason, "SECONDARY_WITHOUT_OWNER");
    assert.ok(
      ["First", "Second"].includes(claimed.ownerName),
      "the refusal must name a group that uses the folder: " + JSON.stringify(claimed),
    );

    const borrowed = await f.refusal(
      () => f.updateGroup(host, third.id, "Third", [folders["third-main"], shared]),
      "S2b: adding an ownerless shared folder as an additional root",
    );
    assert.equal(borrowed.reason, "SECONDARY_WITHOUT_OWNER");
    f.assertSameSnapshot(before, f.snapshot(room.dataDir), "S2b refused attempts");

    const promoted = await f.updateGroup(
      host,
      first.id,
      "First",
      [folders["owner-main"], shared],
      shared,
    );
    assert.equal(f.baseName(promoted.primaryPath), "empty");
    const context = await f.contextAt(host, shared);
    assert.equal(
      context?.groupId,
      first.id,
      "a group that already registers the folder may promote it: " + JSON.stringify(context),
    );
  }),
);

scenario("S2c", "Detaching or demoting a borrowed primary root is refused", async () =>
  withHost("S2c", async ({ host, room, folders }) => {
    const { owner, borrower } = await f.ownerAndBorrower(host, folders);
    const ownerMain = f.rootNamed(owner, "owner-main");
    const ownerPrivate = f.rootNamed(owner, "owner-private");
    const borrowerMain = f.rootNamed(borrower, "borrower-main");
    await f.updateGroup(host, borrower.id, "Borrower", [borrowerMain, ownerMain]);
    const ownerSession = await f.addSession(host, ownerMain, "Owner chat");

    const before = f.snapshot(room.dataDir);
    const detached = await f.refusal(
      () => f.updateGroup(host, owner.id, "Owner", [ownerPrivate], ownerPrivate),
      "S2c: the owner dropping a borrowed primary root",
    );
    assert.equal(detached.reason, "SHARED_ROOT_IN_USE");
    assert.equal(detached.ownerName, "Borrower", "the refusal must name the borrower");

    const demoted = await f.refusal(
      () =>
        f.updateGroup(host, owner.id, "Owner", [ownerPrivate, ownerMain], ownerPrivate),
      "S2c: the owner demoting a borrowed primary root",
    );
    assert.equal(demoted.reason, "SHARED_ROOT_IN_USE");
    f.assertSameSnapshot(before, f.snapshot(room.dataDir), "S2c refused detach or demotion");

    await f.updateGroup(host, borrower.id, "Borrower", [borrowerMain]);
    const afterDrop = await f.snapshot(room.dataDir);
    assert.deepEqual(
      sessionsUnder(afterDrop, "owner-main").includes(ownerSession.id),
      true,
      "dropping the borrower removed the owner's chat",
    );

    await f.updateGroup(host, owner.id, "Owner", [ownerPrivate, ownerMain], ownerPrivate);
    const after = f.snapshot(room.dataDir);
    assert.deepEqual(
      after.sessions,
      before.sessions,
      "demoting after the borrower dropped the folder moved chats",
    );
    const context = await f.contextAt(host, ownerMain);
    assert.equal(
      context?.groupId,
      owner.id,
      "the demoted folder still resolves to its owner: " + JSON.stringify(context),
    );
  }),
);

scenario("S2d", "An empty folder can still be shared and claimed", async () =>
  withHost("S2d", async ({ host, folders }) => {
    const borrower = await f.createGroup(host, "Borrower", [folders["borrower-main"]]);
    const shared = await f.updateGroup(host, borrower.id, "Borrower", [
      folders["borrower-main"],
      folders["empty"],
    ]);
    assert.deepEqual(f.rootPaths(shared).map((path) => f.baseName(path)), [
      "borrower-main",
      "empty",
    ]);
    const claimed = await f.updateGroup(
      host,
      borrower.id,
      "Borrower",
      [folders["borrower-main"], folders["empty"]],
      folders["empty"],
    );
    assert.equal(f.baseName(claimed.primaryPath), "empty");
    const context = await f.contextAt(host, folders["empty"]);
    assert.equal(context?.groupId, borrower.id);
  }),
);

scenario("S3", "Deleting the borrower keeps every owner artifact alive", async () =>
  withHost("S3", async ({ host, room, folders }) => {
    const { owner, borrower } = await f.ownerAndBorrower(host, folders);
    const ownerMain = f.rootNamed(owner, "owner-main");
    const borrowerMain = f.rootNamed(borrower, "borrower-main");
    const borrowerOnly = folders["borrower-only"];
    await f.updateGroup(host, borrower.id, "Borrower", [
      borrowerMain,
      ownerMain,
      borrowerOnly,
    ]);

    const ownerSession = await f.addSession(host, ownerMain, "Owner chat");
    await f.addMemory(host, ownerMain, "owner-path");
    const ownerTask = await f.addTask(host, ownerMain, "Owner task");
    await f.addGroupInstructions(host, owner.id, "Owner instructions");
    await f.addGroupMemory(host, owner.id, "owner-group");
    const exclusiveSession = await f.addSession(host, borrowerOnly, "Exclusive chat");
    await f.addMemory(host, borrowerOnly, "borrower-path");
    const exclusiveTask = await f.addTask(host, borrowerOnly, "Exclusive task");
    const turnId = await beginTurn(host, ownerSession.id);

    const before = f.snapshot(room.dataDir);
    const removed = await host.call("projects.remove", {
      path: borrowerMain,
      deleteGroup: true,
    });
    assert.ok(
      Array.isArray(removed.removedPaths),
      "projects.remove reported no removed paths: " + JSON.stringify(removed),
    );
    assert.ok(
      !removed.removedPaths.some((path) => f.baseName(path) === "owner-main"),
      "deleting the borrower included the shared owner folder: " +
        JSON.stringify(removed.removedPaths),
    );

    const after = f.snapshot(room.dataDir);
    assert.deepEqual(
      sessionsUnder(after, "owner-main"),
      sessionsUnder(before, "owner-main"),
      "the owner's sessions changed when the borrower was deleted",
    );
    assert.ok(
      sessionsUnder(after, "owner-main").includes(ownerSession.id),
      "the owner's chat is gone after deleting the borrower",
    );
    assert.equal(sessionsUnder(after, "borrower-only").length, 0, "exclusive secondary chats survived");
    assert.equal(
      after.projects.some((row) => f.baseName(row.path) === "borrower-only"),
      false,
      "the exclusive secondary project row survived",
    );
    assert.equal(
      after.projects.some((row) => f.baseName(row.path) === "borrower-main"),
      false,
      "the borrower's own project row survived",
    );
    const ownerTaskBefore = before.tasks.find((row) => row.id === ownerTask.id);
    const ownerTaskAfter = after.tasks.find((row) => row.id === ownerTask.id);
    assert.deepEqual(
      ownerTaskAfter,
      ownerTaskBefore,
      "the owner's scheduled task changed or was deleted with the borrower",
    );
    // A task bound to a deleted project is paused and keeps its history; the
    // product never deletes the task row itself.
    const exclusiveTaskAfter = after.tasks.find((row) => row.id === exclusiveTask.id);
    assert.ok(exclusiveTaskAfter, "the exclusive secondary's scheduled task was deleted");
    assert.equal(
      exclusiveTaskAfter.enabled,
      0,
      "the exclusive secondary's scheduled task must be paused: " + JSON.stringify(exclusiveTaskAfter),
    );
    assert.ok(
      JSON.parse(exclusiveTaskAfter.config_json).workspacePath.endsWith("borrower-only"),
      "the paused task lost its workspace: " + exclusiveTaskAfter.config_json,
    );
    assert.deepEqual(
      after.tasks.filter((row) => row.id !== exclusiveTask.id),
      before.tasks.filter((row) => row.id !== exclusiveTask.id),
      "deleting the borrower changed the remaining scheduled tasks",
    );
    assert.ok(
      f.kvRows(after, "projectMemory").some((row) => f.baseName(row.key) === "owner-main"),
      "the owner's path-scoped memory was deleted",
    );
    assert.equal(
      f.kvRows(after, "projectMemory").some((row) => f.baseName(row.key) === "borrower-only"),
      false,
      "the exclusive secondary's memory survived",
    );
    assert.ok(
      f.kvRows(after, "projectGroupInstructions").some((row) => row.key === owner.id),
      "the owner's group instructions were deleted",
    );
    assert.ok(
      f.kvRows(after, "projectGroupMemory").some((row) => row.key === owner.id),
      "the owner's group memory was deleted",
    );
    assert.equal(
      f.kvRows(after, "projectGroups").some((row) => row.key === borrower.id),
      false,
      "the borrower's group record survived",
    );
    assert.deepEqual(
      f.folderNames(room.workspace),
      ["borrower-main", "borrower-only", "empty", "owner-main", "owner-private", "third-main"],
      "deleting a project must not delete its folders from disk",
    );
    assert.equal(
      (await f.contextAt(host, ownerMain))?.groupId,
      owner.id,
      "the shared folder lost its owner context after deleting the borrower",
    );
    await host.call("session.endTurn", {
      turnId,
      status: "completed",
      createNotification: false,
    });
    const listed = await host.call("session.list", {});
    assert.ok(
      listed.sessions.some((entry) => entry.id === ownerSession.id),
      "the owner's chat vanished from session.list",
    );
    assert.equal(
      listed.sessions.some((entry) => entry.id === exclusiveSession.id),
      false,
      "the exclusive secondary's chat is still listed",
    );
  }),
);

scenario("S4", "Deleting the owner keeps every borrowing registration", async () =>
  withHost("S4", async ({ host, room, folders }) => {
    const { owner, borrower } = await f.ownerAndBorrower(host, folders);
    const ownerMain = f.rootNamed(owner, "owner-main");
    const borrowerMain = f.rootNamed(borrower, "borrower-main");
    const third = await f.createGroup(host, "Third", [folders["third-main"]]);
    await f.updateGroup(host, borrower.id, "Borrower", [borrowerMain, ownerMain]);
    await f.updateGroup(host, third.id, "Third", [folders["third-main"], ownerMain]);
    const ownerSession = await f.addSession(host, ownerMain, "Owner chat");

    await host.call("projects.remove", { path: ownerMain, deleteGroup: true });
    const after = f.snapshot(room.dataDir);
    assert.equal(
      after.sessions.some((row) => row.id === ownerSession.id),
      false,
      "the owner's chat must go with the owner",
    );
    assert.ok(
      f.folderNames(room.workspace).includes("owner-main"),
      "deleting the owner removed the folder from disk",
    );

    const groups = await f.listGroups(host);
    for (const name of ["Borrower", "Third"]) {
      assert.ok(
        f.rootPaths(f.namedGroup(groups, name)).some(
          (path) => f.baseName(path) === "owner-main",
        ),
        name + " lost its registration of the shared folder",
      );
    }
    assert.equal(
      await f.contextAt(host, ownerMain),
      null,
      "an ambiguously shared folder must fall back to path-scoped context",
    );

    const fresh = await f.addSession(host, ownerMain, "After the owner was deleted");
    const afterChat = f.snapshot(room.dataDir);
    assert.ok(
      afterChat.sessions.some((row) => row.id === fresh.id),
      "a new chat in the shared folder was not persisted",
    );
  }),
);

scenario("S5", "The shared root is granted alone, not the owner's other folders", async () =>
  withHost("S5", async ({ host, folders }) => {
    const { owner, borrower } = await f.ownerAndBorrower(host, folders);
    const ownerMain = f.rootNamed(owner, "owner-main");
    const ownerPrivate = f.rootNamed(owner, "owner-private");
    const borrowerMain = f.rootNamed(borrower, "borrower-main");
    await f.updateGroup(host, borrower.id, "Borrower", [borrowerMain, ownerMain]);
    const borrowerSession = await f.addSession(host, borrowerMain, "Borrower chat");

    const evaluate = async (folderPath) =>
      host.call("permissions.evaluate", {
        sessionId: borrowerSession.id,
        toolName: "Write",
        args: { path: folderPath + "/note.txt" },
      });

    const shared = await evaluate(ownerMain);
    assert.equal(
      shared.externalPathPermission,
      false,
      "the shared root must be writable in place: " + JSON.stringify(shared),
    );
    const own = await evaluate(borrowerMain);
    assert.equal(own.externalPathPermission, false, JSON.stringify(own));
    const privateRoot = await evaluate(ownerPrivate);
    assert.equal(
      privateRoot.externalPathPermission,
      true,
      "the owner's private folder must still follow the external-path flow: " +
        JSON.stringify(privateRoot),
    );
  }),
);

scenario("S6", "A shared folder's chats stay with their primary owner", async () =>
  withHost("S6", async ({ host, room, folders }) => {
    const { owner, borrower } = await f.ownerAndBorrower(host, folders);
    const ownerMain = f.rootNamed(owner, "owner-main");
    const ownerPrivate = f.rootNamed(owner, "owner-private");
    const borrowerMain = f.rootNamed(borrower, "borrower-main");
    await f.updateGroup(host, borrower.id, "Borrower", [borrowerMain, ownerMain]);

    const sharedChat = await f.addSession(host, ownerMain, "Shared root chat");
    const privateChat = await f.addSession(host, ownerPrivate, "Owner private chat");
    const borrowerChat = await f.addSession(host, borrowerMain, "Borrower chat");

    const snap = f.snapshot(room.dataDir);
    const pathById = new Map(snap.projects.map((row) => [row.id, row.path]));
    for (const chat of [sharedChat, privateChat, borrowerChat]) {
      const row = snap.sessions.find((entry) => entry.id === chat.id);
      assert.ok(row, "chat " + chat.id + " has no session row");
      assert.ok(pathById.has(row.project_id), "chat " + chat.id + " has no project row");
    }
    const sharedRow = snap.sessions.find((entry) => entry.id === sharedChat.id);
    assert.equal(
      f.baseName(pathById.get(sharedRow.project_id)),
      "owner-main",
      "a chat written in the shared folder must belong to the owner's project",
    );

    const groups = await f.listGroups(host);
    const owners = groups.filter((group) =>
      (group.roots ?? []).some((root) => f.baseName(root.path) === "owner-main"),
    );
    assert.equal(
      owners.length,
      2,
      "exactly the owner group and one borrower register the folder: " +
        JSON.stringify(owners.map((group) => group.name)),
    );
    assert.equal(
      owners.filter((group) => f.baseName(group.primaryPath) === "owner-main").length,
      1,
      "the shared folder must have exactly one primary owner",
    );

    const projects = (await host.call("projects.list", {})).projects;
    assert.equal(
      new Set(projects.map((project) => project.path)).size,
      projects.length,
      "a project row is duplicated across the shared folder",
    );
  }),
);

if (process.platform === "win32") {
scenario("S11", "An alias-spelled standalone project's folder still refuses another project", async () => {
  const room = f.openScenario(scratch, "S11");
  const first = f.hostFor(binary, room.dataDir);
  try {
    await first.start();
    await f.addSession(first, room.folders["owner-main"], "Standalone chat");
    await f.addMemory(first, room.folders["owner-main"], "owner-path");
  } finally {
    await first.stop();
  }

  // Rewrite the stored spellings to the Windows extended-length form of the
  // same folder: the identity key normalizes it to the canonical path, while
  // the stored spelling no longer matches the canonical path byte for byte.
  const db = new DatabaseSync(join(room.dataDir, "pi.sqlite"));
  try {
    const row = db
      .prepare("SELECT path FROM projects WHERE id IN (SELECT project_id FROM sessions)")
      .get();
    assert.ok(row?.path, "the fixture has no standalone project row");
    const alias = String.fromCharCode(92, 92, 63, 92) + row.path.replace(/\//g, String.fromCharCode(92));
    assert.notEqual(alias, row.path, "the alias spelling must differ from the stored path: " + row.path);
    db.prepare("UPDATE projects SET path = ? WHERE path = ?").run(alias, row.path);
    db.prepare("UPDATE kv SET key = ? WHERE ns = 'projectMemory' AND key = ?").run(alias, row.path);
  } finally {
    db.close();
  }

  const reopened = f.hostFor(binary, room.dataDir);
  try {
    await reopened.start();
    const borrower = await f.createGroup(reopened, "Borrower", [room.folders["borrower-main"]]);
    const before = f.snapshot(room.dataDir);
    const data = await f.refusal(
      () =>
        f.updateGroup(reopened, borrower.id, "Borrower", [
          room.folders["borrower-main"],
          room.folders["owner-main"],
        ]),
      "S11: adding a standalone folder stored under an alias spelling",
    );
    assert.equal(
      data.reason,
      "INDEPENDENT_OWNER",
      "the refusal must name the owning project: " + JSON.stringify(data),
    );
    assert.equal(data.ownerName, "owner-main");
    f.assertSameSnapshot(before, f.snapshot(room.dataDir), "S11 refused edit");
  } finally {
    try {
      await reopened.stop();
    } finally {
      f.removeScenario(room);
    }
  }
});

}

let failed = 0;
for (const entry of scenarios) {
  const started = Date.now();
  try {
    await entry.run();
    console.log("PASS " + entry.id + " — " + entry.title + " (" + (Date.now() - started) + "ms)");
  } catch (error) {
    failed += 1;
    console.error("FAIL " + entry.id + " — " + entry.title);
    console.error(error?.stack ?? String(error));
  }
}
if (failed > 0) {
  console.error("\n" + failed + " of " + scenarios.length + " scenarios failed");
  process.exitCode = 1;
} else {
  console.log("\nAll " + scenarios.length + " scenarios passed");
}
