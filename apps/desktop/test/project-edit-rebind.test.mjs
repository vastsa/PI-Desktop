import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { rebindEditedProjectState } = await import(
  "../src/lib/project-edit-rebind.ts"
);
const {
  loadRecentProjects,
  rememberProject,
  replaceRecentProjectPath,
} = await import("../src/lib/recent-projects.ts");
const { buildProjectIndex } = await import("../src/lib/project-archive.ts");

function withLocalStorage(fn) {
  const storage = new Map();
  const previous = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear(),
  };
  try {
    return fn();
  } finally {
    globalThis.localStorage = previous;
  }
}

const makeGroup = (primaryPath, name = "AAA", roots = [primaryPath]) => ({
  id: "group-1",
  name,
  primaryPath,
  roots: roots.map((path, position) => ({ path, name: path.split("/").pop(), position })),
  createdAt: 1,
  updatedAt: 2,
  pinned: false,
  lastOpenedAt: 2,
  legacy: false,
});

test("replacing an empty project's primary folder rebinds sidebar, workspace, and recents with no duplicate (#3257)", () => {
  withLocalStorage(() => {
    rememberProject({ path: "/tmp/AAA", name: "AAA" });
    const group = makeGroup("/tmp/BBB", "AAA");

    const rebound = rebindEditedProjectState({
      previousPath: "/tmp/AAA",
      group,
      sessions: [],
      openProjectPaths: ["/tmp/AAA", "/tmp/other"],
      openProjects: [
        { path: "/tmp/AAA", name: "AAA", branch: "main" },
        { path: "/tmp/other", name: "Other" },
      ],
      projectMeta: {
        "/tmp/AAA": { name: "AAA", pinned: true, order: 0 },
        "/tmp/other": { name: "Other", order: 1 },
      },
      activeProjectPath: "/tmp/AAA",
      workspace: { path: "/tmp/AAA", name: "AAA", branch: "main" },
    });

    assert.equal(rebound.replacedPrevious, true);
    assert.equal(rebound.reboundActiveWorkspace, true);
    assert.deepEqual(rebound.openProjectPaths, ["/tmp/BBB", "/tmp/other"]);
    assert.deepEqual(
      rebound.openProjects.map((p) => [p.path, p.name]),
      [
        ["/tmp/BBB", "AAA"],
        ["/tmp/other", "Other"],
      ],
    );
    assert.equal(rebound.activeProjectPath, "/tmp/BBB");
    assert.equal(rebound.workspace?.path, "/tmp/BBB");
    assert.equal(rebound.projectMeta["/tmp/AAA"], undefined);
    assert.deepEqual(rebound.projectMeta["/tmp/BBB"], {
      name: "AAA",
      pinned: true,
      order: 0,
    });

    replaceRecentProjectPath("/tmp/AAA", "/tmp/BBB", rebound.normalizedName);
    const recents = loadRecentProjects();
    assert.deepEqual(
      recents.map((p) => [p.path, p.name]),
      [["/tmp/BBB", "AAA"]],
    );

    const archive = buildProjectIndex({
      durableProjects: [group],
      recents,
      sessionProjects: [],
      workspace: rebound.workspace,
      projectMeta: rebound.projectMeta,
    });
    assert.equal(archive.length, 1);
    assert.equal(archive[0].path, "/tmp/BBB");
    assert.equal(archive[0].name, "AAA");
  });
});

test("replacing primary when the old folder still owns chats keeps the old folder and exposes the promoted primary in the sidebar", () => {
  const group = makeGroup("/tmp/BBB", "AAA");
  const rebound = rebindEditedProjectState({
    previousPath: "/tmp/AAA",
    group,
    sessions: [
      {
        id: "s-1",
        title: "Existing chat",
        projectPath: "/tmp/AAA",
        createdAt: "2026-12-28T00:00:00Z",
        updatedAt: "2026-12-28T00:00:00Z",
      },
    ],
    openProjectPaths: ["/tmp/AAA"],
    openProjects: [{ path: "/tmp/AAA", name: "AAA" }],
    projectMeta: { "/tmp/AAA": { name: "AAA" } },
    activeProjectPath: "/tmp/AAA",
    workspace: { path: "/tmp/AAA", name: "AAA" },
  });

  assert.equal(rebound.replacedPrevious, false);
  assert.equal(rebound.reboundActiveWorkspace, false);
  assert.deepEqual(rebound.openProjectPaths, ["/tmp/AAA", "/tmp/BBB"]);
  assert.deepEqual(
    rebound.openProjects.map((p) => p.path),
    ["/tmp/AAA", "/tmp/BBB"],
  );
  assert.equal(rebound.projectMeta["/tmp/BBB"]?.name, "AAA");
});

test("renaming without changing the primary folder keeps existing paths untouched", () => {
  const group = makeGroup("/tmp/AAA", "Renamed");
  const rebound = rebindEditedProjectState({
    previousPath: "/tmp/AAA",
    group,
    sessions: [],
    openProjectPaths: ["/tmp/AAA"],
    openProjects: [{ path: "/tmp/AAA", name: "AAA" }],
    projectMeta: { "/tmp/AAA": { name: "AAA", pinned: true } },
    activeProjectPath: "/tmp/AAA",
    workspace: { path: "/tmp/AAA", name: "AAA" },
  });

  assert.equal(rebound.replacedPrevious, false);
  assert.equal(rebound.reboundActiveWorkspace, false);
  assert.deepEqual(rebound.openProjectPaths, ["/tmp/AAA"]);
  assert.equal(rebound.workspace?.name, "Renamed");
  assert.equal(rebound.projectMeta["/tmp/AAA"]?.name, "Renamed");
  assert.equal(rebound.projectMeta["/tmp/AAA"]?.pinned, true);
});

test("promoting a folder while the old folder stays in the group keeps one sidebar row (#3381)", () => {
  const group = makeGroup("/tmp/BBB", "AAA", ["/tmp/BBB", "/tmp/AAA"]);
  const rebound = rebindEditedProjectState({
    previousPath: "/tmp/AAA",
    group,
    sessions: [
      {
        id: "s-1",
        title: "Existing chat",
        projectPath: "/tmp/AAA",
        createdAt: "2026-12-28T00:00:00Z",
        updatedAt: "2026-12-28T00:00:00Z",
      },
    ],
    openProjectPaths: ["/tmp/AAA", "/tmp/other"],
    openProjects: [
      { path: "/tmp/AAA", name: "AAA" },
      { path: "/tmp/other", name: "Other" },
    ],
    projectMeta: {
      "/tmp/AAA": { name: "AAA", pinned: true },
      "/tmp/other": { name: "Other" },
    },
    activeProjectPath: "/tmp/AAA",
    workspace: { path: "/tmp/AAA", name: "AAA", branch: "main" },
  });

  assert.equal(rebound.replacedPrevious, false);
  assert.equal(rebound.reboundActiveWorkspace, false);
  assert.deepEqual(rebound.openProjectPaths, ["/tmp/AAA", "/tmp/other"]);
  assert.deepEqual(
    rebound.openProjects.map((p) => [p.path, p.name]),
    [
      ["/tmp/AAA", "AAA"],
      ["/tmp/other", "Other"],
    ],
  );
  assert.equal(rebound.projectMeta["/tmp/AAA"]?.name, "AAA");
  assert.equal(rebound.projectMeta["/tmp/AAA"]?.pinned, true);
  assert.equal(rebound.workspace?.path, "/tmp/AAA");
  assert.equal(rebound.workspace?.name, "AAA");
});

test("promoting a folder while keeping the old one in the group renames the single row (#3381)", () => {
  const group = makeGroup("/tmp/BBB", "Renamed", ["/tmp/BBB", "/tmp/AAA"]);
  const rebound = rebindEditedProjectState({
    previousPath: "/tmp/AAA",
    group,
    sessions: [
      {
        id: "s-1",
        title: "Existing chat",
        projectPath: "/tmp/AAA",
        createdAt: "2026-12-28T00:00:00Z",
        updatedAt: "2026-12-28T00:00:00Z",
      },
    ],
    openProjectPaths: ["/tmp/AAA"],
    openProjects: [{ path: "/tmp/AAA", name: "AAA" }],
    projectMeta: { "/tmp/AAA": { name: "AAA" } },
    activeProjectPath: "/tmp/AAA",
    workspace: { path: "/tmp/AAA", name: "AAA" },
  });

  assert.deepEqual(rebound.openProjectPaths, ["/tmp/AAA"]);
  assert.equal(rebound.openProjects[0]?.name, "Renamed");
  assert.equal(rebound.projectMeta["/tmp/AAA"]?.name, "Renamed");
  assert.equal(rebound.workspace?.name, "Renamed");
});

test("promoting an open folder keeps its row when the chat-owning folder has no sidebar row (#3381)", () => {
  const group = makeGroup("/tmp/BBB", "Renamed", ["/tmp/BBB", "/tmp/AAA"]);
  const rebound = rebindEditedProjectState({
    previousPath: "/tmp/AAA",
    group,
    sessions: [
      {
        id: "s-1",
        title: "Existing chat",
        projectPath: "/tmp/AAA",
        createdAt: "2026-12-28T00:00:00Z",
        updatedAt: "2026-12-28T00:00:00Z",
      },
    ],
    openProjectPaths: ["/tmp/BBB", "/tmp/other"],
    openProjects: [
      { path: "/tmp/BBB", name: "BBB" },
      { path: "/tmp/other", name: "Other" },
    ],
    projectMeta: {
      "/tmp/BBB": { pinned: true },
      "/tmp/other": { name: "Other" },
    },
    activeProjectPath: "/tmp/BBB",
    workspace: { path: "/tmp/BBB", name: "BBB" },
  });

  assert.deepEqual(rebound.openProjectPaths, ["/tmp/BBB", "/tmp/other"]);
  assert.deepEqual(
    rebound.openProjects.map((p) => [p.path, p.name]),
    [
      ["/tmp/BBB", "Renamed"],
      ["/tmp/other", "Other"],
    ],
  );
  assert.equal(rebound.projectMeta["/tmp/BBB"]?.name, "Renamed");
  assert.equal(rebound.projectMeta["/tmp/BBB"]?.pinned, true);
  assert.equal(rebound.projectMeta["/tmp/AAA"], undefined);
});
