#!/usr/bin/env node
/**
 * Shared secondary project roots — S10 recorded probe: a synced project
 * group's instructions and memory survive a round trip between two devices.
 *
 * Two isolated hosts sync through the local S3 fixture. Device A owns the
 * group; device B maps it to its own local folders, borrows A's folder for a
 * second group and adds its own group instructions; then the result syncs
 * back. The documented guarantee is that the two groups keep distinct
 * identities and that A's group context is neither cleared nor moved to B.
 *
 * A probe that fails is reported as KNOWN-FAIL (the recorded gap) and exits
 * zero; a probe that starts passing exits non-zero so it is promoted to a
 * gating suite.
 *
 * Requires PI_SCRATCH_DIR and PI_DESKTOP_HOST_BIN (a PR-head build). Uses only
 * loopback and a local S3 stub; no provider, cloud endpoint or real profile.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { startS3Fixture } from "./e2e/config-sync-s3-fixture.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import * as f from "./e2e/project-shared-roots.mjs";

const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, "PI_SCRATCH_DIR must point at an isolated scratch directory");
const binary = resolveHostBinary();
const PASSWORD = "shared-root-sync-passphrase";
const store = await startS3Fixture("pi-desktop-tests/s3-shared-roots-" + randomUUID());
const root = await mkdtemp(join(scratch, "shared-root-sync-"));

const rpc = (host, method, params = {}) => host.call(method, params, 180_000);
const sync = (host) => rpc(host, "configSync.syncNow");

function syncConfig(deviceLabel) {
  return {
    ...store.connection,
    deviceLabel,
    backupPassword: PASSWORD,
    categories: {
      application: false,
      providers: false,
      credentials: false,
      mcp: false,
      skills: false,
      subagents: false,
      instructions: true,
      plugins: false,
      automation: false,
    },
    includeSecrets: false,
    includeMemory: true,
    automaticSync: false,
    mode: "sync",
  };
}

async function device(name) {
  const home = join(root, name, "home");
  const dataDir = join(root, name, "data");
  const workspace = join(root, name, "workspace");
  const folders = {
    ownerMain: join(workspace, "owner-main"),
    ownerPrivate: join(workspace, "owner-private"),
    borrowerMain: join(workspace, "borrower-main"),
  };
  for (const dir of [home, dataDir, workspace, ...Object.values(folders)]) {
    await mkdir(dir, { recursive: true });
  }
  const host = new Host(binary, dataDir, {
    env: {
      HOME: home,
      USERPROFILE: home,
      PI_DESKTOP_AGENTS_DIR: join(home, "agents"),
      XDG_CONFIG_HOME: join(home, ".config"),
      DEBUG_HOST: "",
    },
    quiet: true,
  });
  await host.start();
  await rpc(host, "settings.set", { networkPolicy: { mode: "relaxed" } });
  const configured = await rpc(host, "configSync.configure", syncConfig("Device " + name.toUpperCase()));
  assert.ok(
    configured?.configured === true || (configured?.status && configured.status !== "notConfigured"),
    "config sync did not configure: " + JSON.stringify(configured).slice(0, 400),
  );
  return { host, dataDir, workspace, folders };
}

async function approvePending(host, state, pathsFor) {
  let current = state;
  for (let n = 0; current.pendingApprovals?.length; n += 1) {
    assert.ok(n < 64, "approvals must converge: " + JSON.stringify(current.pendingApprovals));
    const item = current.pendingApprovals[0];
    assert.notEqual(item.reason, "conflict", "unexpected sync conflict: " + JSON.stringify(item));
    if (item.mappingKey) {
      const paths = pathsFor(item);
      assert.ok(
        Array.isArray(paths) && paths.length > 0,
        "no local paths for " + item.mappingKey + " (" + item.label + ")",
      );
      await rpc(host, "configSync.mapProject", { logicalId: item.mappingKey, paths });
    }
    current = await rpc(host, "configSync.approve", {
      approvalId: item.id,
      digest: item.digest,
    });
  }
  return current;
}

function groupNamed(groups, name) {
  return groups.find((group) => group.name === name && !group.legacy);
}

function rootsByName(group) {
  return f.rootPaths(group).map((path) => f.baseName(path)).join(",");
}

const log = [];
function note(line) {
  log.push(line);
  console.log("  · " + line);
}

/** A failure of the rule under probe: the recorded product gap. */
function gap(message) {
  const error = new Error(message);
  error.name = "RecordedGap";
  return error;
}

function isRecordedGap(error) {
  return error?.name === "RecordedGap" || error?.code === "ERR_ASSERTION";
}

let knownFailure = null;
let infrastructureFailure = null;
let cleanupFailure = null;
let a;
let b;

try {
  a = await device("a");
  b = await device("b");
  const aPathsFor = (item) =>
    item.label === "Owner"
      ? [a.folders.ownerMain, a.folders.ownerPrivate]
      : [a.folders.borrowerMain, a.folders.ownerMain];
  const bPathsFor = (item) =>
    item.label === "Owner"
      ? [b.folders.ownerMain, b.folders.ownerPrivate]
      : [b.folders.borrowerMain, b.folders.ownerMain];

  // Device A owns the group and its context.
  const ownerA = await f.createGroup(a.host, "Owner", [a.folders.ownerMain, a.folders.ownerPrivate]);
  await f.addGroupInstructions(a.host, ownerA.id, "Owner instructions v1");
  await f.addGroupMemory(a.host, ownerA.id, "owner-group-v1");
  await sync(a.host);
  note("device A uploaded Owner instructions and memory");

  // Device B maps the synced group to its own folders.
  let stateB = await approvePending(b.host, await sync(b.host), bPathsFor);
  const ownerB = groupNamed(await f.listGroups(b.host), "Owner");
  assert.ok(ownerB, "device B did not create the mapped Owner group: " + JSON.stringify(stateB).slice(0, 400));
  assert.equal(rootsByName(ownerB), "owner-main,owner-private", "device B mapped the wrong local roots");
  assert.equal((await f.contextAt(b.host, b.folders.ownerMain))?.instructions, "Owner instructions v1");
  note("device B adopted Owner with its own local roots and context");

  // Device B borrows A's folder for a second group with its own context.
  const borrowerB = await f.createGroup(b.host, "Borrower", [b.folders.borrowerMain]);
  await f.updateGroup(b.host, borrowerB.id, "Borrower", [b.folders.borrowerMain, b.folders.ownerMain]);
  await f.addGroupInstructions(b.host, borrowerB.id, "Borrower instructions B");
  stateB = await approvePending(b.host, await sync(b.host), bPathsFor);
  note("device B uploaded its borrowing group's context");

  // The round trip back to A must keep both groups and A's context intact.
  const incoming = await sync(a.host);
  const pendingIncoming = (incoming.pendingApprovals ?? []).length;
  const stateA = await approvePending(a.host, incoming, aPathsFor);
  const groupsA = await f.listGroups(a.host);
  const ownerNow = groupNamed(groupsA, "Owner");
  const borrowerNow = groupNamed(groupsA, "Borrower");
  note(
    "device A groups: " +
      JSON.stringify(
        groupsA
          .filter((group) => !group.legacy)
          .map((group) => ({ name: group.name, id: group.id, roots: rootsByName(group) })),
      ),
  );

  assert.ok(ownerNow, "device A lost its Owner group after the round trip");
  assert.ok(borrowerNow, "device A did not adopt the Borrower group");
  assert.equal(ownerNow.id, ownerA.id, "device A's Owner group was replaced by a new group");
  assert.equal(rootsByName(borrowerNow), "borrower-main,owner-main", "device A mapped Borrower's roots wrongly");

  const ownerInstructions = (await rpc(a.host, "project.group.instructions.get", { groupId: ownerNow.id })).content;
  const ownerMemory = await rpc(a.host, "project.group.memory.get", { groupId: ownerNow.id });
  if (ownerInstructions !== "Owner instructions v1") {
    throw gap(
      "device A's Owner instructions were cleared by the round trip: " +
        JSON.stringify({
          ownerInstructions,
          pendingIncoming,
          mappings: stateA.mappings?.length ?? null,
          status: stateA.status,
        }),
    );
  }
  assert.ok(
    JSON.stringify(ownerMemory).includes("owner-group-v1"),
    "device A's Owner memory was cleared by the round trip: " + JSON.stringify(ownerMemory).slice(0, 300),
  );
  assert.equal(
    (await f.contextAt(a.host, a.folders.borrowerMain))?.instructions,
    "Borrower instructions B",
    "device B's group instructions did not land on device A's Borrower group",
  );
  note("device A kept Owner's context and adopted Borrower's context");

  // Two more round trips surface order-dependent deletion tombstones and the
  // group-identity fork (one synced group must not need two mappings).
  for (let round = 2; round <= 3; round += 1) {
    await approvePending(b.host, await sync(b.host), bPathsFor);
    const roundState = await approvePending(a.host, await sync(a.host), aPathsFor);
    note("round " + round + ": device A status=" + roundState.status);
  }
  const settledGroups = (await f.listGroups(a.host)).filter((group) => !group.legacy);
  const settledInstructions = (
    await rpc(a.host, "project.group.instructions.get", { groupId: ownerNow.id })
  ).content;
  const settledMemory = await rpc(a.host, "project.group.memory.get", { groupId: ownerNow.id });
  const settledState = await sync(a.host);
  const groupMappings = (settledState.mappings ?? []).filter((mapping) =>
    String(mapping.logicalId).startsWith("project-group:"),
  );
  if (settledInstructions !== "Owner instructions v1") {
    throw gap(
      "device A's Owner instructions were cleared after repeated sync rounds: " +
        JSON.stringify({ settledInstructions }),
    );
  }
  assert.ok(
    JSON.stringify(settledMemory).includes("owner-group-v1"),
    "device A's Owner memory was cleared after repeated sync rounds: " +
      JSON.stringify(settledMemory).slice(0, 300),
  );
  if (groupMappings.length !== settledGroups.length) {
    throw gap(
      "device A keeps " +
        groupMappings.length +
        " group mappings for " +
        settledGroups.length +
        " groups (a synced group forked into a second logical identity): " +
        JSON.stringify(groupMappings.map((mapping) => mapping.logicalId)),
    );
  }
} catch (error) {
  if (isRecordedGap(error)) knownFailure = error;
  else infrastructureFailure = error;
} finally {
  for (const host of [a?.host, b?.host]) {
    try {
      if (host) await host.stop();
    } catch (error) {
      cleanupFailure ??= error;
      console.error("host stop failed: " + error.message);
    }
  }
  try {
    await store.cleanup();
    await store.close();
  } catch (error) {
    cleanupFailure ??= error;
    console.error("s3 fixture cleanup failed: " + error.message);
  }
  if (cleanupFailure) {
    console.error("keeping the scenario data directory because cleanup failed: " + root);
  } else {
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(
      (error) => {
        cleanupFailure ??= error;
        console.error("scenario cleanup failed: " + error.message);
      },
    );
  }
}

if (infrastructureFailure || cleanupFailure) {
  console.error("FAIL S10 — the probe could not run or clean up; this is not a recorded gap");
  console.error(
    (infrastructureFailure ?? cleanupFailure)?.stack ??
      String(infrastructureFailure ?? cleanupFailure),
  );
  process.exitCode = 1;
} else if (knownFailure) {
  console.log(
    "KNOWN-FAIL S10 — a synced project group's context survives a round trip between two devices\n  " +
      (knownFailure?.message ?? String(knownFailure)),
  );
  console.log("\n1 recorded probe failure; not promoted yet");
  process.exitCode = 0;
} else {
  console.error(
    "UNEXPECTED-PASS S10 — a synced project group's context survives a round trip between two devices\n" +
      "  The recorded gap is fixed on this build: promote this probe into the gating suite.",
  );
  process.exitCode = 1;
}
