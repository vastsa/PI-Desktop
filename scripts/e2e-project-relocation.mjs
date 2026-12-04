import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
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

test("relocation refuses a project with an isolated Git conversation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pie-project-relocation-worktree-"));
  const old = join(root, "old");
  const next = join(root, "next");
  const env = { ...process.env, HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: "1" };
  const host = new Host(binary, join(root, "data"), { env });
  const git = (...args) => execFileSync("git", ["-C", old, ...args], { env, stdio: "pipe" });
  try {
    await mkdir(old);
    git("init", "-q", "-b", "main");
    await writeFile(join(old, "fixture.txt"), "fixture\n");
    git("add", "fixture.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Seed");
    await host.start();
    const { group } = await host.call("project.group.create", { name: "Original", folders: [old] });
    const { session } = await host.call("session.create", {
      projectPath: old, title: "Isolated", isolated: true,
    });
    await rename(old, next);
    await assert.rejects(host.call("project.group.update", {
      groupId: group.id, name: "Moved", folders: [next], primary: next,
    }), { errorCode: "WORKTREE_MOVE_UNSUPPORTED" });
    assert.deepEqual((await host.call("project.groups.list")).groups, [group]);
    await rename(next, old);
    assert.ok((await host.call("worktree.pendingWork", { sessionId: session.id })).pending);
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("an imported task follows its original folder when the parent moves too", { skip: process.platform === "win32" }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pie-project-relocation-alias-")));
  const parent = join(root, "old");
  const next = join(root, "next");
  const original = join(parent, "project");
  const firstAlias = join(root, "first-alias");
  const secondAlias = join(root, "second-alias");
  const parentAlias = join(root, "links", "parent-alias");
  const host = new Host(binary, join(root, "data"), { env: { HOME: root, USERPROFILE: root } });
  try {
    await mkdir(original, { recursive: true });
    const oldPath = await realpath(original);
    await symlink(oldPath, firstAlias);
    await symlink(firstAlias, secondAlias);
    await mkdir(join(root, "links"));
    await symlink("../old", parentAlias);
    await host.start();
    const { group } = await host.call("project.group.create", { name: "Original", folders: [original] });
    const aliases = [firstAlias, secondAlias, join(parentAlias, "project")];
    const { imported } = await host.call("scheduled.import", {
      tasks: aliases.map((workspacePath, index) => ({
        id: `alias-${index}`, title: `Alias ${index}`, prompt: "Fixture", cadence: "manual",
        config: { workspacePath }, enabled: false,
      })),
    });
    assert.equal(imported, aliases.length);
    await rename(parent, next);
    const moved = join(next, "project");
    await host.call("project.group.update", {
      groupId: group.id, name: group.name, folders: [moved], primary: moved,
    });
    const { tasks } = await host.call("scheduled.list");
    assert.deepEqual(tasks.map(({ workspacePath }) => workspacePath), Array(aliases.length).fill(await realpath(moved)));
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("a legacy task admitted in the current project blocks relocation before its turn starts", async () => {
  await withMovedProject(async ({ oldPath, moved, host, session, update }) => {
    // Restore the fixture briefly so it is the host's active workspace at admission.
    await rename(moved, oldPath);
    await host.call("workspace.set", { path: oldPath });
    const { task } = await host.call("scheduled.create", {
      title: "Legacy unbound", prompt: "Fixture", cadence: "manual",
    });
    const run = await host.call("scheduled.run", { id: task.id });
    const { session: active } = await host.call("session.get", { id: run.sessionId });
    assert.equal(active.projectPath, session.projectPath);
    await rename(oldPath, moved);
    await assert.rejects(update(moved), { errorCode: "AGENT_BUSY" });
    await host.call("scheduled.finishRun", { runId: run.runId, status: "completed" });
    assert.equal((await update(moved)).relocatedFrom, session.projectPath);
  });
});

test("a relocation cannot drop a source MCP override or take over a destination override", async () => {
  await withMovedProject(async ({ root, oldPath, moved, host, group, session, update }) => {
    const id = "fixture";
    await host.call("mcp.upsert", { id, label: "Fixture", level: "global", transport: "stdio", command: "not-run" });
    const source = session.projectPath;
    const target = canonical(await realpath(moved));
    const active = async (projectPath) =>
      (await host.call("mcp.active", { projectPath })).servers.some((server) => server.id === id);
    const setEnabled = (projectPath, enabled) =>
      host.call("mcp.setEnabled", { id, level: "global", projectPath, enabled });
    await setEnabled(target, false);
    await assert.rejects(update(moved), { errorCode: "CONFLICT" });
    assert.equal(await active(target), false);
    await setEnabled(target, true);
    await setEnabled(source, false);
    await assert.rejects(update(moved), { errorCode: "PROJECT_RELOCATION_CAPABILITIES" });
    assert.equal(await active(source), false);
    assert.deepEqual((await host.call("project.groups.list")).groups, [group]);
    await rename(moved, oldPath);
    assert.equal(await active(source), false);
    if (process.platform !== "win32") {
      await setEnabled(source, true);
      const alias = join(root, "source-alias");
      await symlink(source, alias);
      await setEnabled(alias, false);
      await rename(oldPath, moved);
      await assert.rejects(update(moved), { errorCode: "PROJECT_RELOCATION_CAPABILITIES" });
      await rename(moved, oldPath);
      assert.equal(await active(alias), false);
    }
  });
});

test("incomplete and missing project scans preserve disabled local capabilities", async () => {
  await withMovedProject(async ({ oldPath, moved, host, session, update }) => {
    await rename(moved, oldPath);
    const selected = { level: "project", projectPath: session.projectPath };
    const { server } = await host.call("mcp.upsert", {
      ...selected, id: "local", label: "Local", transport: "stdio", command: "not-run",
    });
    const { skill } = await host.call("skills.create", {
      ...selected, name: "Local Skill", body: "Fixture",
    });
    await host.call("mcp.setEnabled", { ...selected, id: server.id, enabled: false });
    await host.call("skills.setEnabled", { ...selected, id: skill.id, enabled: false });
    const config = await readFile(server.path);
    try {
      await writeFile(server.path, "{");
      assert.deepEqual((await host.call("mcp.active", selected)).servers, []);
    } finally {
      await writeFile(server.path, config);
    }
    assert.equal((await host.call("mcp.list", selected)).servers[0].enabled, false);
    if (process.platform !== "win32" && process.getuid() !== 0) {
      const dirs = ["servers", "skills"].map((leaf) => join(oldPath, ".agents", leaf));
      try {
        await Promise.all(dirs.map((dir) => chmod(dir, 0o400)));
        assert.deepEqual((await host.call("mcp.active", selected)).servers, []);
        assert.deepEqual((await host.call("skills.active", selected)).skills, []);
      } finally {
        await Promise.all(dirs.map((dir) => chmod(dir, 0o700)));
      }
      assert.equal((await host.call("mcp.list", selected)).servers[0].enabled, false);
      assert.equal((await host.call("skills.list", selected)).skills[0].enabled, false);
    }
    await rename(oldPath, moved);
    await host.restart();
    assert.deepEqual((await host.call("mcp.active", selected)).servers, []);
    assert.deepEqual((await host.call("skills.active", selected)).skills, []);
    await assert.rejects(update(moved), { errorCode: "PROJECT_RELOCATION_CAPABILITIES" });
    await rename(moved, oldPath);
    assert.equal((await host.call("mcp.list", selected)).servers[0].enabled, false);
    assert.equal((await host.call("skills.list", selected)).skills[0].enabled, false);
  });
});

test("committed relocations are recoverable after restart until the sidebar persists them", async () => {
  await withMovedProject(async ({ root, moved, host, group, session }) => {
    const firstPath = canonical(await realpath(moved));
    await host.call("project.group.update", {
      groupId: group.id, name: "Moved", folders: [moved], primary: moved,
    });
    await host.restart();
    const last = join(root, "last");
    await rename(moved, last);
    const lastPath = canonical(await realpath(last));
    const expected = [
      { sequence: 1, sourcePath: session.projectPath, projectPath: firstPath, name: "Moved" },
      { sequence: 2, sourcePath: firstPath, projectPath: lastPath, name: "Last" },
    ];
    const next = await host.call("project.group.update", {
      groupId: group.id, name: "Last", folders: [last], primary: last,
    });
    assert.deepEqual(next.sidebarRelocations, expected);
    assert.deepEqual((await host.call("project.sidebarRelocations.list")).relocations, expected);
    await host.call("project.sidebarRelocations.ack", { sequence: 1 });
    assert.deepEqual((await host.call("project.sidebarRelocations.list")).relocations, expected.slice(1));
    await host.call("project.sidebarRelocations.ack", { sequence: 2 });
    assert.deepEqual((await host.call("project.sidebarRelocations.list")).relocations, []);
  });
});
