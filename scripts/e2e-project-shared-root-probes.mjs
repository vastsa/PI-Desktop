#!/usr/bin/env node
/**
 * Shared secondary project roots — recorded blocker probes.
 *
 * These probes assert the documented rule on a shape that exists in real user
 * databases. A probe that fails is reported as KNOWN-FAIL (the recorded gap)
 * and does not fail the run; a probe that starts passing must be promoted to
 * the gating suite, so this script exits non-zero and says so.
 *
 * Requires PI_SCRATCH_DIR, PI_DESKTOP_HOST_BIN (PR-head build) and
 * PI_DESKTOP_LEGACY_HOST_BIN (an `origin/main` build whose schema is v43).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";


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

function sessionsUnder(snap, folder) {
  const ids = new Set(
    snap.projects.filter((row) => f.baseName(row.path) === folder).map((row) => row.id),
  );
  return snap.sessions
    .filter((row) => ids.has(row.project_id))
    .map((row) => row.id)
    .sort();
}

/**
 * S9 — historical shape: a standalone project's folder was registered as
 * another group's additional root by a build that allowed it. Deleting that
 * borrowing group must preserve the standalone project's row, chats and
 * memory, because another project still registers the folder.
 */
async function s9() {
  const room = f.openScenario(scratch, "S9");
  const legacy = new Host(legacyBinary, room.dataDir, { quiet: true });
  let ownerChat;
  try {
    await legacy.start();
    ownerChat = await f.addSession(legacy, room.folders["owner-main"], "Standalone owner chat");
    await f.addMemory(legacy, room.folders["owner-main"], "owner-path");
    const borrower = await f.createGroup(legacy, "Borrower", [room.folders["borrower-main"]]);
    await f.updateGroup(legacy, borrower.id, "Borrower", [
      room.folders["borrower-main"],
      room.folders["owner-main"],
    ]);
  } finally {
    await legacy.stop();
  }
  if (f.schemaVersion(room.dataDir) !== 43) {
    throw new Error(
      "fixture precondition: the historical binary must produce a schema v43 database, got " +
        f.schemaVersion(room.dataDir),
    );
  }

  const host = new Host(currentBinary, room.dataDir, { quiet: true });
  try {
    await host.start();
    const before = f.snapshot(room.dataDir);
    if (!before.projects.some((row) => f.baseName(row.path) === "owner-main")) {
      throw new Error(
        "fixture precondition: no standalone project row at owner-main: " +
          JSON.stringify(before.projects),
      );
    }
    const ownerChatsBefore = sessionsUnder(before, "owner-main");
    if (!ownerChatsBefore.includes(ownerChat.id)) {
      throw new Error("fixture precondition: the chat is not bound to owner-main");
    }

    await host.call("projects.remove", {
      path: room.folders["borrower-main"],
      deleteGroup: true,
    });
    const after = f.snapshot(room.dataDir);

    assert.ok(
      after.projects.some((row) => f.baseName(row.path) === "owner-main"),
      "the standalone project row at owner-main was deleted with the borrowing group",
    );
    assert.deepEqual(
      sessionsUnder(after, "owner-main"),
      ownerChatsBefore,
      "the standalone project's chats were deleted with the borrowing group",
    );
    assert.ok(
      f.kvRows(after, "projectMemory").some((row) => f.baseName(row.key) === "owner-main"),
      "the standalone project's memory was deleted with the borrowing group",
    );
  } finally {
    try {
      await host.stop();
    } finally {
      f.removeScenario(room);
    }
  }
}



const probes = [
  {
    id: "S9",
    title: "Deleting a historical borrowing group preserves a standalone project's folder",
    run: s9,
  },
];
let unexpectedPasses = 0;
let knownFailures = 0;
let realFailures = 0;

// Only a rule assertion is the recorded product gap. Prep, process start and
// fixture errors must fail the run so an environment fault cannot look like a
// known product gap.
function isRecordedGap(error) {
  return error?.code === "ERR_ASSERTION";
}

for (const probe of probes) {
  try {
    await probe.run();
    unexpectedPasses += 1;
    console.error(
      "UNEXPECTED-PASS " +
        probe.id +
        " — " +
        probe.title +
        "\n  The recorded gap is fixed on this build: promote this probe into the gating suite.",
    );
  } catch (error) {
    if (isRecordedGap(error)) {
      knownFailures += 1;
      console.log(
        "KNOWN-FAIL " + probe.id + " — " + probe.title + "\n  " + (error?.message ?? String(error)),
      );
    } else {
      realFailures += 1;
      console.error(
        "FAIL " + probe.id + " — " + probe.title + " (environment or fixture failure, not a recorded gap)",
      );
      console.error(error?.stack ?? String(error));
    }
  }
}

if (unexpectedPasses > 0 || realFailures > 0) {
  if (unexpectedPasses > 0) {
    console.error("\n" + unexpectedPasses + " probe(s) now pass and must be promoted to a gate");
  }
  if (realFailures > 0) {
    console.error("\n" + realFailures + " probe(s) failed to run");
  }
  process.exitCode = 1;
} else {
  console.log("\n" + knownFailures + " recorded probe failure(s); none promoted yet");
}
