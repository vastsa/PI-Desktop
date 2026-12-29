import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFile } from "node:fs/promises";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createWorkPanelSlice, remoteFileTabPath } = await import("../src/stores/slices/work-panel-slice.ts");
const {
  browserPluginTab,
  fileManagerPluginTab,
  fileWorkPanelTab,
  subagentWorkPanelTab,
  toolWorkPanelTab,
} = await import("../src/lib/work-panel-tabs.ts");

// Remote plan artifacts have no local tab strip (#2789): the work panel store
// routes their opens to a read-only preview request consumed by the remote
// workspace view, reusing the existing remote fsRead channel.
const remoteSession = {
  id: "remote:host:one", source: "remote", title: "Remote task", messageCount: 0,
  mode: "agent", thinkingLevel: "inherit", permissionMode: "ask",
  remoteHostKey: "host",
  capabilities: { canPrompt: true, canStop: true, canRefresh: true, canReadWorkspace: true },
};
const localSession = { id: "local-one", title: "Local", messageCount: 0, mode: "agent", thinkingLevel: "inherit", permissionMode: "ask" };

function harness(sessions, activeSessionId) {
  let state = {
    sessions, activeSessionId,
    workPanelOpen: false, workPanelTabs: [], activeWorkPanelTabId: null,
    workPanelContexts: {}, workPanelFileRequest: null, remoteFileRequest: null,
    fileManagerTabReceipts: {}, pluginViews: [],
  };
  const deps = {
    get: () => state,
    set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    isSessionSelectionPending: () => false,
  };
  return { get: () => state, panel: createWorkPanelSlice(deps) };
}

test("a remote plan artifact open becomes a read-only preview request", () => {
  const h = harness([remoteSession], remoteSession.id);
  h.panel.openWorkPanelTabForSession(remoteSession.id, fileWorkPanelTab(".pi/plan/plan-1.md"));
  const state = h.get();
  assert.deepEqual(state.remoteFileRequest, { sessionId: "remote:host:one", path: ".pi/plan/plan-1.md", seq: 1 });
  assert.equal(state.workPanelOpen, true);
  assert.equal(state.workPanelTabs.length, 0);
  assert.equal(state.workPanelContexts[remoteSession.id], undefined);
});

test("the file-manager view a local session would prefer downgrades to the same remote preview", () => {
  const h = harness([remoteSession], remoteSession.id);
  h.panel.openWorkPanelTabForSession(remoteSession.id, fileManagerPluginTab(".pi/plan/plan-1.md"));
  assert.deepEqual(h.get().remoteFileRequest, { sessionId: "remote:host:one", path: ".pi/plan/plan-1.md", seq: 1 });
});

test("remote tool, browser and subagent tabs stay closed", () => {
  for (const tab of [toolWorkPanelTab("review"), browserPluginTab("https://example.com"), subagentWorkPanelTab("d1")]) {
    const h = harness([remoteSession], remoteSession.id);
    h.panel.openWorkPanelTabForSession(remoteSession.id, tab);
    assert.equal(h.get().remoteFileRequest, null);
    assert.equal(h.get().workPanelOpen, false);
  }
});

test("a background remote artifact records the request without revealing the panel", () => {
  const h = harness([remoteSession, localSession], localSession.id);
  h.panel.openWorkPanelTabForSession(remoteSession.id, fileWorkPanelTab(".pi/plan/plan-2.md"));
  const state = h.get();
  assert.equal(state.remoteFileRequest?.sessionId, "remote:host:one");
  assert.equal(state.workPanelOpen, false);
  assert.equal(state.workPanelTabs.length, 0);
});

test("remote sessions missing from the inventory still route read-only without an empty panel", () => {
  const h = harness([localSession], "remote:host:gone");
  h.panel.openWorkPanelTabForSession("remote:host:gone", fileWorkPanelTab(".pi/plan/x.md"));
  const state = h.get();
  assert.deepEqual(state.remoteFileRequest, { sessionId: "remote:host:gone", path: ".pi/plan/x.md", seq: 1 });
  assert.equal(state.workPanelOpen, false);
});

test("local sessions keep the tab strip and never produce a remote request", () => {
  const h = harness([localSession], localSession.id);
  h.panel.openWorkPanelTabForSession(localSession.id, fileWorkPanelTab("README.md"));
  const state = h.get();
  assert.equal(state.remoteFileRequest, null);
  assert.equal(state.workPanelTabs.length, 1);
  assert.equal(state.workPanelOpen, true);
});

test("remoteFileTabPath maps only file and file-manager tabs to a remote path", () => {
  assert.equal(remoteFileTabPath(fileWorkPanelTab("a/b.md")), "a/b.md");
  assert.equal(remoteFileTabPath(fileManagerPluginTab(".pi\\plan\\x.md")), ".pi/plan/x.md");
  assert.equal(remoteFileTabPath(browserPluginTab("https://example.com")), null);
  assert.equal(remoteFileTabPath(subagentWorkPanelTab("d1")), null);
  assert.equal(remoteFileTabPath(toolWorkPanelTab("review")), null);
  assert.equal(remoteFileTabPath({ id: "file:", kind: "file" }), null);
});

test("the renderer surfaces stay wired to the remote preview request", async () => {
  const [card, view] = await Promise.all([
    readFile(new URL("../src/features/chat/transcript/PlanHistoryCard.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/components/remote/RemoteWorkspace.tsx", import.meta.url), "utf8"),
  ]);
  // The history card enables the artifact button for read-capable remote sessions.
  assert.match(card, /remoteReadAllowed/);
  assert.match(card, /disabled=\{!artifactViewAllowed\}/);
  // The remote view consumes each request once across remounts.
  assert.match(view, /state\.remoteFileRequest/);
  assert.match(view, /handledRemoteFileRequestSeq/);
});
