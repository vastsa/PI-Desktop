import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { api } = await import("../src/lib/api.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createProjectSlice } = await import("../src/stores/slices/project-slice.ts");

// #2741 review: when the post-delete cleanup (`closeProjectPath`) fails, the
// fallback must DROP only the removed paths and KEEP everything else. The
// original inverted `filter(isRemovedPath)` predicate did the opposite: it
// kept the deleted project's stale entries and closed every unrelated open
// project.
function fixture(t, overrides = {}) {
  let state = {
    activeSessionId: null,
    sessions: [
      { id: "s-gone", title: "Gone", projectPath: "/gone", messageCount: 0 },
    ],
    sessionMeta: {},
    pendingPlans: {}, planCheckpoints: {}, planningStates: {},
    runningSessions: {}, agentStatuses: {}, latestTurnResults: {}, sessionOutcomes: {},
    sessionCompactions: {}, sessionHistory: {}, queuedPrompts: {},
    pendingPermissions: {}, pendingAsks: {}, askDrafts: {},
    fileManagerProjects: new Set(), fileManagerTabReceipts: {},
    workPanelContexts: {}, workPanelTabs: [], activeWorkPanelTabId: null,
    workPanelOpen: false, workPanelFileRequest: null, navStack: [], navIndex: -1,
    retainedSessionIds: [], retainedTranscripts: {},
    projectMeta: { "/gone": { pinned: false } },
    workspace: { path: "/gone", name: "gone" },
    activeProjectPath: "/gone",
    openProjectPaths: ["/gone", "/kept"],
    openProjects: [
      { path: "/gone", name: "gone" },
      { path: "/kept", name: "kept" },
    ],
    ...overrides.initial,
    refreshSessions: async () => {},
    showToast: () => {},
    resetWorkPanelContext: () => {},
  };
  const get = () => state;
  const set = (update) => {
    state = { ...state, ...(typeof update === "function" ? update(state) : update) };
  };
  const runtime = createSessionRuntime({ get, set });
  const withoutRecordKey = (record, key) => {
    const result = { ...record };
    delete result[key];
    return result;
  };
  const removals = [];
  t.mock.method(api, "removeProject", async (path) => {
    removals.push(path);
    return { removed: true, sessionsRemoved: 1, paths: ["/gone"] };
  });
  const project = createProjectSlice({
    get, set, runtime, withoutRecordKey,
    withProjectDisplayName: (workspace) => workspace,
    promoteProjectPath: (paths, path) => [path, ...paths.filter((item) => item !== path)],
    removeProjectPath: (paths, path) => paths.filter((item) => item !== path),
    upsertWorkspace: (projects, workspace) => [
      ...projects.filter((item) => item.path !== workspace.path),
      workspace,
    ],
    persistCurrentSidebar: () => {},
  });
  Object.assign(state, project);
  // `createProjectSlice` ships its own `closeProjectPath`, so the assignment
  // above would silently replace whatever stub the state was built with
  // (#2741 review). The selected stub — the test's override, or the failing
  // default below — is wired in AFTER the slice so it is exactly what
  // `deleteProject` calls, on both the normal and the failure paths.
  const closeCalls = [];
  state.closeProjectPath =
    overrides.closeProjectPath ??
    // Default failure stub: every call is recorded, then it really throws —
    // the production catch must be what recovers, not a stub that never ran.
    (async (path) => {
      closeCalls.push(path);
      throw new Error("closeProjectPath failed");
    });
  // Expose `set` so test stubs can drive the same state the slice sees.
  return { get, set, removals, closeCalls };
}

test("a failed cleanup after a successful group delete keeps unrelated open projects open", async (t) => {
  // localStorage is unavailable in the test runner; `removeRecentProject`
  // failures are swallowed by the caller, so this only exercises that guard.
  const previous = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });

  const f = fixture(t);
  await f.get().deleteProject("/gone", { deleteGroup: true });

  assert.deepEqual(f.removals, ["/gone"]);
  // The default close stub really ran and threw before the fallback cleanup:
  // the fixture wires it in after the slice, so a clobbering `Object.assign`
  // cannot quietly substitute the slice's own close for the failure.
  assert.deepEqual(f.closeCalls, ["/gone"]);
  const state = f.get();
  // The deleted root's stale entries are dropped...
  assert.deepEqual(state.openProjectPaths, ["/kept"]);
  assert.deepEqual(state.openProjects.map((project) => project.path), ["/kept"]);
  assert.equal(state.projectMeta["/gone"], undefined);
  assert.equal(state.activeProjectPath, undefined);
  assert.equal(state.workspace, null);
  // ...and the removed session's local state is cleared too.
  assert.deepEqual(state.sessions, []);
});

// #2741 review round 2: `isOpen` must detect a removed OPEN root on its own.
// The inverted `.some((openPath) => !isRemovedPath(openPath))` predicate made
// the guard fire only when an unrelated project was open, so with no active
// workspace and only the removed root open, neither `closeProjectPath` nor the
// fallback ran and the stale `/gone` entry survived the delete.
test("an open removed root is closed even with no active workspace", async (t) => {
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  t.after(() => {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });

  const closed = [];
  let closeSettled = false;
  const f = fixture(t, {
    initial: {
      // Inactive desktop: no active project, only the removed root is open.
      workspace: null,
      activeProjectPath: undefined,
      openProjectPaths: ["/gone"],
      openProjects: [{ path: "/gone", name: "gone" }],
    },
    closeProjectPath: async (path) => {
      // The injection must actually run: record the close so the assertions
      // below can prove the normal path, not the fallback, cleaned up.
      closed.push(path);
      // A normal close drops the path from the open lists.
      const state = f.get();
      f.set({
        openProjectPaths: state.openProjectPaths.filter((p) => p !== path),
        openProjects: state.openProjects.filter((p) => p.path !== path),
      });
      // Settled only AFTER `f.set` took effect: if the stub aborted early the
      // production catch would recover via the fallback and mask it.
      closeSettled = true;
    },
  });
  await f.get().deleteProject("/gone", { deleteGroup: true });

  const state = f.get();
  // The injected normal close ran (the fixture wires it in after the slice).
  assert.deepEqual(closed, ["/gone"]);
  // ...and it completed: the stub's own `f.set` state change landed.
  assert.equal(closeSettled, true);
  assert.deepEqual(state.openProjectPaths, []);
  assert.deepEqual(state.openProjects, []);
  assert.equal(state.projectMeta["/gone"], undefined);
});

// The fallback filters stay negated: when `closeProjectPath` fails, the
// recovery must drop only removed paths and keep everything else — including
// when the removed root is the only open project.
test("a failed cleanup still drops only removed paths with no unrelated open project", async (t) => {
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  t.after(() => {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  });

  const f = fixture(t, {
    initial: {
      workspace: null,
      activeProjectPath: undefined,
      openProjectPaths: ["/gone", "/kept"],
      openProjects: [{ path: "/gone", name: "gone" }, { path: "/kept", name: "kept" }],
    },
  });
  await f.get().deleteProject("/gone", { deleteGroup: true });

  // The failing default stub really ran and threw (the fixture wires the
  // selected stub in after the slice, so it cannot be clobbered).
  assert.deepEqual(f.closeCalls, ["/gone"]);
  const state = f.get();
  assert.deepEqual(state.openProjectPaths, ["/kept"]);
  assert.deepEqual(state.openProjects.map((project) => project.path), ["/kept"]);
  assert.equal(state.activeProjectPath, undefined);
  assert.equal(state.workspace, null);
});
