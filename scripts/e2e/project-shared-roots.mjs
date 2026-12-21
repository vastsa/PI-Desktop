/**
 * Fixture and assertion helpers for the shared project root E2E scenarios.
 *
 * Every helper works on the durable state a user can observe: the host RPC
 * answers and the rows in `pi.sqlite`. No assertion reads a mutation response
 * alone, so a rule that is reported but not persisted still fails the suite.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Host } from "./host.mjs";
import { shortJson } from "./assert.mjs";

const FOLDER_NAMES = [
  "owner-main",
  "owner-private",
  "borrower-main",
  "borrower-only",
  "third-main",
  "empty",
];

const KV_NAMESPACES = [
  "projectGroups",
  "projectMemory",
  "projectGroupMemory",
  "projectGroupInstructions",
];

/** One isolated data directory, workspace and folder set for a scenario. */
export function openScenario(scratch, id) {
  const root = mkdtempSync(join(scratch, "shared-roots-" + id.toLowerCase() + "-"));
  const dataDir = join(root, "data");
  const workspace = join(root, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const folders = {};
  for (const name of FOLDER_NAMES) {
    folders[name] = join(workspace, name);
    mkdirSync(folders[name], { recursive: true });
  }
  return { root, dataDir, workspace, folders };
}

export function removeScenario(scenario) {
  rmSync(scenario.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}

export function hostFor(binary, dataDir) {
  return new Host(binary, dataDir);
}

/** The durable rows a shared root can move, lose, or keep. */
export function snapshot(dataDir) {
  const db = new DatabaseSync(join(dataDir, "pi.sqlite"));
  try {
    return {
      projects: db.prepare("SELECT id, path FROM projects ORDER BY id").all(),
      sessions: db.prepare("SELECT id, project_id FROM sessions ORDER BY id").all(),
      tasks: db
        .prepare("SELECT id, project_id, enabled, config_json FROM scheduled_tasks ORDER BY id")
        .all(),
      kv: db
        .prepare(
          "SELECT ns, key, value_json FROM kv WHERE ns IN (" +
            KV_NAMESPACES.map(() => "?").join(", ") +
            ") ORDER BY ns, key",
        )
        .all(...KV_NAMESPACES),
    };
  } finally {
    db.close();
  }
}

export function assertSameSnapshot(before, after, label) {
  for (const slice of ["projects", "sessions", "tasks", "kv"]) {
    try {
      assert.deepEqual(after[slice], before[slice]);
    } catch {
      throw new Error(
        label +
          ": " +
          slice +
          " changed\n  before: " +
          shortJson(before[slice], 2_000) +
          "\n  after:  " +
          shortJson(after[slice], 2_000),
      );
    }
  }
}

export function folderNames(workspace) {
  return readdirSync(workspace).sort();
}

export function schemaVersion(dataDir) {
  const db = new DatabaseSync(join(dataDir, "pi.sqlite"));
  try {
    return db.prepare("PRAGMA user_version").get().user_version;
  } finally {
    db.close();
  }
}

export function integrityCheck(dataDir) {
  const db = new DatabaseSync(join(dataDir, "pi.sqlite"));
  try {
    return db.prepare("PRAGMA integrity_check").get().integrity_check;
  } finally {
    db.close();
  }
}

export function backupPath(dataDir) {
  return join(dataDir, "pi.sqlite.v43.bak");
}

export function backupVersion(dataDir) {
  const db = new DatabaseSync(backupPath(dataDir));
  try {
    return db.prepare("PRAGMA user_version").get().user_version;
  } finally {
    db.close();
  }
}

export function backupIntegrity(dataDir) {
  const db = new DatabaseSync(backupPath(dataDir));
  try {
    return db.prepare("PRAGMA integrity_check").get().integrity_check;
  } finally {
    db.close();
  }
}

export async function listGroups(host) {
  return (await host.call("project.groups.list")).groups;
}

export function namedGroup(groups, name) {
  const group = groups.find((candidate) => candidate.name === name && !candidate.legacy);
  assert.ok(
    group,
    "group " + name + " is missing from " + shortJson(groups, 1_500),
  );
  return group;
}

export function rootPaths(group) {
  return (group.roots ?? []).map((root) => root.path);
}

export function rootNamed(group, name) {
  const match = (group.roots ?? []).find((root) => root.name === name);
  assert.ok(match, "root " + name + " missing from " + shortJson(group, 1_500));
  return match.path;
}

export async function contextAt(host, path) {
  return (await host.call("project.group.context", { path })).context;
}

export async function createGroup(host, name, folders) {
  const created = await host.call("project.group.create", { name, folders });
  assert.ok(created?.group?.id, "project.group.create returned no group: " + shortJson(created));
  return created.group;
}

export async function updateGroup(host, groupId, name, folders, primary) {
  const params = { groupId, name, folders };
  if (primary) params.primary = primary;
  const updated = await host.call("project.group.update", params);
  assert.ok(updated?.group?.id, "project.group.update returned no group: " + shortJson(updated));
  return updated.group;
}

/** Runs one call that must be refused with CONFLICT and returns its data. */
export async function refusal(call, label) {
  let value;
  try {
    value = await call();
  } catch (error) {
    const wire = error.rpc ?? {};
    const data = wire.data ?? {};
    assert.equal(
      error.errorCode ?? data.errorCode,
      "CONFLICT",
      label + ": expected CONFLICT, got " + shortJson({ code: error.errorCode, wire }),
    );
    return data;
  }
  throw new Error(
    label + ": expected a refusal but the call succeeded: " + shortJson(value ?? null),
  );
}

export async function addSession(host, projectPath, title) {
  const created = await host.call("session.create", { title, mode: "agent", projectPath });
  assert.ok(created?.session?.id, "session.create returned no session: " + shortJson(created));
  return created.session;
}

export async function addTask(host, workspacePath, title) {
  const created = await host.call("scheduled.create", {
    title,
    prompt: "Fixture task",
    cadence: "manual",
    schedule: null,
    workspacePath,
  });
  assert.ok(created?.task?.id, "scheduled.create returned no task: " + shortJson(created));
  return created.task;
}

export async function addMemory(host, projectPath, label) {
  const saved = await host.call("project.memory.set", {
    path: projectPath,
    entries: [{ id: "entry-" + label, title: label, content: "Keep " + label }],
  });
  assert.ok(saved?.memory, "project.memory.set returned no memory: " + shortJson(saved));
  return saved.memory;
}

export async function addGroupInstructions(host, groupId, content) {
  const saved = await host.call("project.group.instructions.set", { groupId, content });
  assert.equal(saved?.content, content, "group instructions were not stored: " + shortJson(saved));
  return saved.content;
}

export async function addGroupMemory(host, groupId, label) {
  const saved = await host.call("project.group.memory.set", {
    groupId,
    entries: [{ id: "entry-" + label, title: label, content: "Keep " + label }],
  });
  assert.ok(saved?.memory, "project.group.memory.set returned no memory: " + shortJson(saved));
  return saved.memory;
}

/** Owner holds two folders (one private), borrower holds its own primary. */
export async function ownerAndBorrower(host, folders) {
  const owner = await createGroup(host, "Owner", [folders["owner-main"], folders["owner-private"]]);
  const borrower = await createGroup(host, "Borrower", [folders["borrower-main"]]);
  return { owner, borrower };
}

export function fileExists(path) {
  return existsSync(path);
}

/** Folder name of a stored project path, whichever separator the host stored. */
export function baseName(path) {
  const parts = String(path ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .split("/");
  return parts[parts.length - 1].toLowerCase();
}

export function kvRows(snap, namespace) {
  return snap.kv.filter((row) => row.ns === namespace);
}

export function kvRow(snap, namespace, key) {
  const row = kvRows(snap, namespace).find((candidate) => candidate.key === key);
  assert.ok(
    row,
    "kv " + namespace + "/" + key + " is missing from " + shortJson(kvRows(snap, namespace), 1_500),
  );
  return row;
}
