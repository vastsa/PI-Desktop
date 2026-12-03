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
function fixture(t) {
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
    refreshSessions: async () => {},
    showToast: () => {},
    resetWorkPanelContext: () => {},
    closeProjectPath: async () => {
      throw new Error("closeProjectPath failed");
    },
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
  return { get, removals };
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
