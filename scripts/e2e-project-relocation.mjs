import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const binary = resolveHostBinary();
const legacyBinary = process.env.PI_DESKTOP_LEGACY_HOST_BIN;
const canonical = (path) => path.replaceAll("\\", "/");

test("a relocated legacy project keeps its chat and resolves tools at the new path after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "pie-project-relocation-"));
  const oldPath = join(root, "original");
  const newPath = join(root, "replacement");
  const sourceDir = join(root, "source");
  const dataDir = join(root, "copy");
  // Isolate capability discovery from the user's installed extensions.
  const env = { HOME: root, USERPROFILE: root };
  const source = new Host(legacyBinary ? resolve(legacyBinary) : binary, sourceDir, { env });
  const host = new Host(binary, dataDir, { env });
  try {
    await mkdir(oldPath);
    await writeFile(join(oldPath, "marker.txt"), "Only in the moved folder");
    const oldCanonical = canonical(await realpath(oldPath));
    const release = await source.start();
    if (legacyBinary) assert.equal(release.version, "0.23.1");
    await source.call("workspace.set", { path: oldPath });
    const { projects: [project] } = await source.call("projects.list");
    const { groups: [group] } = await source.call("project.groups.list");
    assert.equal(group.legacy, true);
    const { session } = await source.call("session.create", {
      title: "Chat before the move", projectPath: oldPath,
    });
    await source.call("session.appendMessage", { sessionId: session.id, message: {
      id: "history", role: "user", content: "Keep this message", createdAt: "2026-01-01T00:00:00Z",
    } });
    await source.call("project.memory.set", { path: oldPath, content: "Keep this project memory" });
    const { task } = await source.call("scheduled.create", {
      title: "Bound task", prompt: "Reply OK", cadence: "manual", schedule: null,
      workspacePath: `${oldCanonical}/`, enabled: false,
    });
    const aliasId = "imported-project-alias";
    if (process.platform !== "win32") {
      const alias = join(root, "alias");
      await symlink(oldPath, alias);
      const { imported } = await source.call("scheduled.import", {
        tasks: [{ id: aliasId, title: "Imported aliased task", prompt: "Reply OK", cadence: "manual",
          config: { workspacePath: alias }, enabled: false }],
      });
      assert.equal(imported, 1);
      const { tasks } = await source.call("scheduled.list");
      assert.equal(tasks.find(({ id }) => id === aliasId)?.workspacePath, oldCanonical);
    }
    await source.stop();
    await cp(sourceDir, dataDir, { recursive: true });
    await rename(oldPath, newPath);
    const newCanonical = canonical(await realpath(newPath));

    await host.start();
    await host.call("projects.create", { path: newPath }); // Empty project opened by mistake.
    const { group: updated, relocatedFrom } = await host.call("project.group.update", {
      groupId: group.id, name: "Moved project", folders: [newPath], primary: newPath,
    });
    assert.equal(relocatedFrom, oldCanonical);
    assert.equal(updated.primaryPath, newCanonical);
    assert.equal(canonical((await host.call("workspace.get")).workspace.path), newCanonical);
    await host.restart();
    assert.equal(canonical((await host.call("workspace.get")).workspace.path), newCanonical);
    const { projects } = await host.call("projects.list");
    assert.deepEqual(projects.map(({ id, path }) => [id, path]), [[project.id, newCanonical]]);
    const { session: restored } = await host.call("session.get", { id: session.id });
    assert.equal(restored.projectPath, newCanonical);
    assert.equal(restored.title, "Chat before the move");
    assert.equal(restored.messages.find(({ id }) => id === "history")?.content, "Keep this message");
    const { memory } = await host.call("project.memory.get", { path: newPath });
    assert.equal(memory.content, "Keep this project memory");
    const { tasks } = await host.call("scheduled.list");
    assert.equal(tasks.find(({ id }) => id === task.id)?.workspacePath, newCanonical);
    if (process.platform !== "win32") {
      assert.equal(tasks.find(({ id }) => id === aliasId)?.workspacePath, newCanonical);
    }
    const read = await host.call("tools.execute", {
      sessionId: session.id, toolCallId: "relocation-read", toolName: "Read",
      args: { path: "marker.txt" }, mode: "agent",
    });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.match(read.content.content, /Only in the moved folder/);
  } finally {
    await Promise.all([source.stop(), host.stop()]);
    await rm(root, { recursive: true, force: true });
  }
});

test("an occupied replacement leaves the original project and both chats unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "pie-project-conflict-"));
  const oldPath = join(root, "original");
  const whereItMoved = join(root, "moved");
  const occupied = join(root, "occupied");
  const memoryOnly = join(root, "memory-only");
  const taskOnly = join(root, "task-only");
  const namedOnly = join(root, "named-only");
  const otherGroup = join(root, "other-group");
  const preferencesOnly = join(root, "preferences-only");
  const host = new Host(binary, join(root, "data"), { env: { HOME: root, USERPROFILE: root } });
  try {
    await Promise.all([oldPath, occupied, memoryOnly, taskOnly, namedOnly, otherGroup, preferencesOnly].map((path) => mkdir(path)));
    await host.start();
    const { group } = await host.call("project.group.create", { name: "Original", folders: [oldPath] });
    const { session: original } = await host.call("session.create", { title: "Source chat", projectPath: oldPath });
    const { session: independent } = await host.call("session.create", { title: "Target chat", projectPath: occupied });
    await host.call("project.memory.set", { path: memoryOnly, content: "Independent memory" });
    await host.call("scheduled.create", {
      title: "Independent workspace", prompt: "Reply OK", cadence: "manual", schedule: null,
      workspacePath: `${taskOnly}/`, enabled: false,
    });
    await host.call("projects.create", { path: namedOnly });
    const namedPath = canonical(await realpath(namedOnly));
    await host.call("project.group.rename", { groupId: `legacy:${namedPath}`, name: "Independent name" });
    await host.call("project.group.create", { name: "Independent group", folders: [otherGroup] });
    const { groups: before } = await host.call("project.groups.list");
    await rename(oldPath, whereItMoved);

    for (const path of [occupied, memoryOnly, taskOnly, namedOnly, otherGroup]) {
      await assert.rejects(host.call("project.group.update", {
        groupId: group.id, name: "Do not replace", folders: [path], primary: path,
      }), { errorCode: "CONFLICT", message: /replacement folder.*project/ }, path);
    }
    const preferencesAlias = process.platform === "win32" ? preferencesOnly : join(root, "preferences-alias");
    if (preferencesAlias !== preferencesOnly) await symlink(preferencesOnly, preferencesAlias);
    await assert.rejects(host.call("project.group.update", {
      groupId: group.id, name: group.name, folders: [preferencesAlias], primary: preferencesAlias,
      protectedPaths: [preferencesOnly],
    }), { errorCode: "CONFLICT" });
    await host.restart();
    assert.deepEqual((await host.call("project.groups.list")).groups, before);
    for (const existing of [original, independent]) {
      const { session } = await host.call("session.get", { id: existing.id });
      assert.equal(session.projectPath, existing.projectPath);
      assert.equal(session.title, existing.title);
    }
    await rename(whereItMoved, oldPath);
    await writeFile(join(oldPath, "restore.txt"), "Source is still usable");
    const read = await host.call("tools.execute", {
      sessionId: original.id, toolCallId: "after-conflict", toolName: "Read",
      args: { path: "restore.txt" }, mode: "agent",
    });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.match(read.content.content, /Source is still usable/);
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

async function withMovedProject(run) {
  const root = await mkdtemp(join(tmpdir(), "pie-project-relocation-guard-"));
  const oldPath = join(root, "original");
  const moved = join(root, "moved");
  const host = new Host(binary, join(root, "data"), { env: { HOME: root, USERPROFILE: root } });
  try {
    await mkdir(oldPath);
    await host.start();
    const { group } = await host.call("project.group.create", { name: "Original", folders: [oldPath] });
    const { session } = await host.call("session.create", { title: "Source chat", projectPath: oldPath });
    await rename(oldPath, moved);
    const update = (path) => host.call("project.group.update", {
      groupId: group.id, name: group.name, folders: [path], primary: path,
    });
    await run({ root, oldPath, moved, host, group, session, update });
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
}

test("a legacy spelling of an occupied replacement never merges two projects", async (t) => {
  await withMovedProject(async ({ root, host, session, update }) => {
    const oldSpelling = join(root, "legacy-target");
    const newSpelling = join(root, "LEGACY-TARGET");
    await mkdir(oldSpelling);
    const { session: target } = await host.call("session.create", { title: "Independent chat", projectPath: oldSpelling });
    await rename(oldSpelling, newSpelling);
    const destination = await realpath(newSpelling);
    if (await realpath(oldSpelling).catch(() => null) !== destination) {
      t.skip("requires a case-insensitive workspace volume");
      return;
    }
    await assert.rejects(update(newSpelling), { errorCode: "CONFLICT" });
    await host.restart();
    const { projects } = await host.call("projects.list");
    assert.equal(projects.length, 2);
    assert.equal((await host.call("session.get", { id: session.id })).session.projectPath, session.projectPath);
    assert.equal((await host.call("session.get", { id: target.id })).session.projectPath, target.projectPath);
  });
});

test("an unreadable original path is not treated as an ordinary replacement", { skip: process.platform === "win32" }, async () => {
  await withMovedProject(async ({ oldPath, moved, host, group, update }) => {
    await symlink(oldPath, oldPath);
    await assert.rejects(update(moved), { message: /inspect original project folder/ });
    assert.deepEqual((await host.call("project.groups.list")).groups, [group]);
  });
});

test("running conversations and tasks must finish before their project can relocate", async () => {
  await withMovedProject(async ({ moved, host, session, update }) => {
    const { turnId } = await host.call("session.beginTurn", { sessionId: session.id });
    await assert.rejects(update(moved), { errorCode: "AGENT_BUSY" });
    assert.equal((await host.call("session.get", { id: session.id })).session.projectPath, session.projectPath);
    await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
    const { task } = await host.call("scheduled.create", {
      title: "Running task", prompt: "Reply OK", cadence: "manual", schedule: null, workspacePath: session.projectPath,
    });
    const { runId } = await host.call("scheduled.run", { id: task.id });
    await assert.rejects(update(moved), { errorCode: "AGENT_BUSY" });
    await host.call("scheduled.finishRun", { runId, status: "completed" });
    assert.equal((await update(moved)).relocatedFrom, session.projectPath);
    await assert.rejects(host.call("session.beginTurn", {
      sessionId: session.id, expectedProjectPath: session.projectPath,
    }), { errorCode: "CONFLICT" });
    const currentPath = canonical(await realpath(moved));
    const next = await host.call("session.beginTurn", {
      sessionId: session.id, expectedProjectPath: currentPath,
    });
    await host.call("session.endTurn", { turnId: next.turnId, status: "completed", createNotification: false });
  });
});
