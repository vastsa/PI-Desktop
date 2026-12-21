#!/usr/bin/env node
/**
 * Shared secondary project roots — migration and downgrade scenarios S7-S8.
 *
 * S7 builds a schema v43 database with the historical binary (`origin/main`),
 * then opens it with the PR-head binary and asserts the v44 upgrade keeps a
 * verified v43 backup and every persisted row. S8 feeds the upgraded database
 * to the historical binary and asserts it refuses to open without touching the
 * file, then that the PR-head binary still opens it.
 *
 * Requires PI_SCRATCH_DIR, PI_DESKTOP_HOST_BIN (PR-head build) and
 * PI_DESKTOP_LEGACY_HOST_BIN (an `origin/main` build whose schema is v43).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Host, resolveHostBinary } from "./e2e/host.mjs";
import * as f from "./e2e/project-shared-roots.mjs";

const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, "PI_SCRATCH_DIR must point at an isolated scratch directory");
const legacyBinary = process.env.PI_DESKTOP_LEGACY_HOST_BIN;
assert.ok(
  legacyBinary && existsSync(legacyBinary),
  "PI_DESKTOP_LEGACY_HOST_BIN must point at a schema v43 host binary built from origin/main",
);
const currentBinary = resolveHostBinary();

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function taskRow(dataDir, id) {
  const db = new DatabaseSync(join(dataDir, "pi.sqlite"));
  try {
    return db
      .prepare("SELECT id, enabled, project_id, config_json FROM scheduled_tasks WHERE id = ?")
      .get(id);
  } finally {
    db.close();
  }
}

let failed = 0;
async function scenario(id, title, run) {
  const started = Date.now();
  try {
    await run();
    console.log("PASS " + id + " — " + title + " (" + (Date.now() - started) + "ms)");
  } catch (error) {
    failed += 1;
    console.error("FAIL " + id + " — " + title);
    console.error(error?.stack ?? String(error));
  }
}

const room = f.openScenario(scratch, "S7-S8");
const folders = room.folders;

/** A schema v43 database with ordinary projects, chats, memory and a task. */
async function buildLegacyFixture() {
  const legacy = new Host(legacyBinary, room.dataDir, { quiet: true });
  let fixture;
  try {
    await legacy.start();
    const owner = await f.createGroup(legacy, "Owner", [
      folders["owner-main"],
      folders["owner-private"],
    ]);
    const borrower = await f.createGroup(legacy, "Borrower", [
      folders["borrower-main"],
      folders["borrower-only"],
    ]);
    const ownerMain = f.rootNamed(owner, "owner-main");
    const borrowerOnly = f.rootNamed(borrower, "borrower-only");
    const ownerChat = await f.addSession(legacy, ownerMain, "Owner chat");
    const borrowerChat = await f.addSession(legacy, borrowerOnly, "Borrower chat");
    await f.addMemory(legacy, ownerMain, "owner-path");
    await f.addMemory(legacy, borrowerOnly, "borrower-path");
    const ownerTask = await f.addTask(legacy, ownerMain, "Owner task");
    await f.addGroupInstructions(legacy, owner.id, "Owner instructions");
    await f.addGroupMemory(legacy, owner.id, "owner-group");
    fixture = {
      ids: {
        owner: owner.id,
        borrower: borrower.id,
        ownerMain,
        borrowerOnly,
        ownerChat: ownerChat.id,
        borrowerChat: borrowerChat.id,
        ownerTask: ownerTask.id,
      },
    };
  } finally {
    await legacy.stop();
  }
  assert.equal(
    f.schemaVersion(room.dataDir),
    43,
    "the historical binary must produce a schema v43 database",
  );
  const snap = f.snapshot(room.dataDir);
  assert.ok(
    snap.sessions.length >= 2 && snap.tasks.length >= 1 && snap.projects.length >= 4,
    "the v43 fixture is incomplete: " + JSON.stringify(snap).slice(0, 800),
  );
  return { ...fixture, snapshot: snap };
}

let fixture;
let upgradedSnapshot;
let backupDigest;
let downgradeDir;

await scenario("S7a", "Build the schema v43 fixture with the historical binary", async () => {
  fixture = await buildLegacyFixture();
});

await scenario("S7b", "A schema v43 database upgrades to v44 and keeps every row", async () => {
  assert.ok(fixture, "S7a must run first");
  const host = new Host(currentBinary, room.dataDir);
  try {
    await host.start();
    assert.equal(f.schemaVersion(room.dataDir), 44, "the upgrade must stamp schema v44");
    assert.ok(f.backupPath(room.dataDir) && existsSync(f.backupPath(room.dataDir)), "the upgrade kept no pi.sqlite.v43.bak");
    assert.equal(f.backupVersion(room.dataDir), 43, "the backup must be a schema v43 database");
    assert.equal(f.backupIntegrity(room.dataDir), "ok", "the backup failed integrity_check");
    const after = f.snapshot(room.dataDir);
    f.assertSameSnapshot(fixture.snapshot, after, "S7 v43 -> v44 upgrade");

    const groups = await f.listGroups(host);
    assert.equal(
      f.rootPaths(f.namedGroup(groups, "Owner")).map((path) => f.baseName(path)).join(","),
      "owner-main,owner-private",
    );
    assert.equal(
      f.rootPaths(f.namedGroup(groups, "Borrower")).map((path) => f.baseName(path)).join(","),
      "borrower-main,borrower-only",
    );
    const contexts = await f.contextAt(host, fixture.ids.ownerMain);
    assert.equal(contexts?.groupId, fixture.ids.owner, "the upgraded owner context was lost");
    assert.equal(contexts.instructions, "Owner instructions");

    // The upgraded database now serves the model the PR adds: the borrower can
    // register the owner's primary folder as a secondary root, without moving
    // the owner's chats or artifacts.
    const shared = await f.updateGroup(host, fixture.ids.borrower, "Borrower", [
      folders["borrower-main"],
      folders["borrower-only"],
      fixture.ids.ownerMain,
    ]);
    assert.ok(
      f.rootPaths(shared).some((path) => f.baseName(path) === "owner-main"),
      "the upgraded host refused a shared secondary root: " + JSON.stringify(shared),
    );
    const afterShare = f.snapshot(room.dataDir);
    assert.deepEqual(afterShare.sessions, after.sessions, "sharing moved chats after the upgrade");
    assert.deepEqual(afterShare.tasks, after.tasks, "sharing changed scheduled tasks after the upgrade");
    upgradedSnapshot = afterShare;

    // Reopening performs no second upgrade and leaves the backup untouched.
    backupDigest = sha256(f.backupPath(room.dataDir));
    await host.restart();
    assert.equal(f.schemaVersion(room.dataDir), 44, "reopening changed the schema version");
    assert.equal(
      sha256(f.backupPath(room.dataDir)),
      backupDigest,
      "reopening rewrote the v43 migration backup",
    );
    f.assertSameSnapshot(upgradedSnapshot, f.snapshot(room.dataDir), "S7 reopen");
  } finally {
    await host.stop();
  }
});

await scenario("S8a", "The historical binary refuses the v44 database without touching it", async () => {
  assert.ok(upgradedSnapshot, "S7 must run first");
  downgradeDir = join(room.root, "downgrade");
  mkdirSync(downgradeDir, { recursive: true });
  const copy = join(downgradeDir, "pi.sqlite");
  const db = new DatabaseSync(join(room.dataDir, "pi.sqlite"), { readOnly: true });
  try {
    db.prepare("VACUUM INTO ?").run(copy);
  } finally {
    db.close();
  }
  const copyBefore = f.snapshot(downgradeDir);
  const refused = spawnSync(legacyBinary, [], {
    env: { ...process.env, PI_DESKTOP_DATA_DIR: downgradeDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.ifError(refused.error);
  assert.notEqual(refused.status, 0, "the historical binary opened a schema v44 database");
  assert.ok(
    refused.stderr.includes("database schema version 44 is newer than supported 43"),
    "the refusal did not explain the schema version: " + (refused.stderr ?? "").slice(-400),
  );
  f.assertSameSnapshot(copyBefore, f.snapshot(downgradeDir), "S8a refused downgrade");
  const versionDb = new DatabaseSync(copy);
  try {
    assert.equal(
      versionDb.prepare("PRAGMA user_version").get().user_version,
      44,
      "the refused database is no longer schema v44",
    );
  } finally {
    versionDb.close();
  }
});

await scenario("S8b", "The PR-head binary still opens the refused v44 copy", async () => {
  assert.ok(downgradeDir, "S8a must run first");
  const host = new Host(currentBinary, downgradeDir, { quiet: true });
  try {
    await host.start();
    assert.equal(f.schemaVersion(downgradeDir), 44);
    const snap = f.snapshot(downgradeDir);
    assert.deepEqual(snap, upgradedSnapshot, "the v44 copy lost rows after a downgrade attempt");
    const sessions = await host.call("session.list", {});
    assert.ok(
      sessions.sessions.some((entry) => entry.id === fixture.ids.ownerChat),
      "the owner's chat is gone from the reopened database",
    );
    const task = taskRow(downgradeDir, fixture.ids.ownerTask);
    assert.ok(task && task.enabled === 1, "the owner's scheduled task changed: " + JSON.stringify(task));
  } finally {
    await host.stop();
  }
});

try {
  f.removeScenario(room);
} catch (error) {
  console.error("cleanup failed: " + error.message);
}

if (failed > 0) {
  console.error("\n" + failed + " of 4 migration scenarios failed");
  process.exitCode = 1;
} else {
  console.log("\nAll 4 migration scenarios passed");
}
