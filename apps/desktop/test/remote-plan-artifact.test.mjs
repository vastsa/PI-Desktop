import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createElement } from "react";
import { register } from "node:module";
import test from "node:test";
import { slotSsr } from "./helpers/slot-ssr.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { createWorkPanelSlice } = await import("../src/stores/slices/work-panel-slice.ts");
const { remoteWorkPanelFileRequest } = await import("../src/lib/work-panel-tabs.ts");

const capabilities = {
  canPrompt: true,
  canStop: true,
  canRefresh: true,
  canReadWorkspace: true,
  canUseLocalTools: false,
};
const remoteSession = {
  id: "remote:fixture:plan",
  source: "remote",
  remoteHostKey: "fixture",
  remoteHostLabel: "Fixture Host",
  remoteProjectId: "project",
  remoteWorkspaceLabel: "Project",
  title: "Remote Plan",
  messageCount: 1,
  mode: "plan",
  permissionMode: "ask",
  thinkingLevel: "inherit",
  capabilities,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const localSession = {
  id: "local-session",
  title: "Local",
  mode: "plan",
  permissionMode: "ask",
  thinkingLevel: "inherit",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const proposal = {
  id: "proposal",
  sessionId: remoteSession.id,
  turnId: "turn",
  toolCallId: "submit-plan",
  version: 1,
  kind: "plan",
  title: "Remote plan",
  markdown: "# Remote plan\n\n- read me",
  question: "Approve?",
  status: "pending",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  artifact: {
    relativePath: ".pi/plan/remote.md",
    sha256: "0".repeat(64),
    sizeBytes: 32,
  },
};

function fixture(sessions = [remoteSession], activeSessionId = remoteSession.id) {
  const state = {
    sessions,
    activeSessionId,
    selectingSessionId: undefined,
    pluginViews: [],
    workPanelOpen: false,
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelContexts: {},
    workPanelFileRequest: null,
    fileManagerProjects: new Set(),
    fileManagerTabReceipts: {},
  };
  const get = () => state;
  const set = (patch) => {
    Object.assign(state, typeof patch === "function" ? patch(state) : patch);
  };
  Object.assign(
    state,
    createWorkPanelSlice({
      get,
      set,
      isSessionSelectionPending: () => false,
    }),
  );
  return state;
}

test("remote file requests stay workspace-relative and never become local tabs", () => {
  assert.deepEqual(remoteWorkPanelFileRequest(remoteSession.id, ".pi/plan/remote.md", 7), {
    path: ".pi/plan/remote.md",
    sessionId: remoteSession.id,
    remote: true,
    seq: 7,
  });
  assert.equal(remoteWorkPanelFileRequest(remoteSession.id, "../secret.md", 8), null);
  assert.equal(remoteWorkPanelFileRequest(remoteSession.id, "/etc/passwd", 9), null);
  assert.equal(remoteWorkPanelFileRequest(remoteSession.id, "C:\\temp\\secret.md", 10), null);
  assert.equal(remoteWorkPanelFileRequest(remoteSession.id, "", 11), null);
});

test("opening a remote Plan artifact uses a session-scoped preview request", () => {
  const state = fixture();
  state.openRemoteFileInWorkPanel(remoteSession.id, ".pi/plan/remote.md");
  assert.equal(state.workPanelOpen, true);
  assert.equal(state.workPanelTabs.length, 0);
  assert.equal(state.workPanelFileRequest.path, ".pi/plan/remote.md");
  assert.equal(state.workPanelFileRequest.sessionId, remoteSession.id);
  assert.equal(state.workPanelFileRequest.remote, true);
  assert.equal(state.workPanelContexts[remoteSession.id].open, true);
  assert.equal(state.workPanelContexts[remoteSession.id].fileRequest.seq, state.workPanelFileRequest.seq);

  state.openRemoteFileInWorkPanel(remoteSession.id, ".pi/plan/next.md");
  assert.equal(state.workPanelFileRequest.path, ".pi/plan/next.md");
  assert.equal(state.workPanelFileRequest.seq, 2);
  assert.equal(state.workPanelTabs.length, 0);
});

test("remote preview requests fail closed without read capability or a remote owner", () => {
  const unreadable = fixture([
    { ...remoteSession, capabilities: { ...capabilities, canReadWorkspace: false } },
  ]);
  unreadable.openRemoteFileInWorkPanel(remoteSession.id, ".pi/plan/remote.md");
  assert.equal(unreadable.workPanelOpen, false);
  assert.equal(unreadable.workPanelFileRequest, null);

  const local = fixture([localSession], localSession.id);
  local.openRemoteFileInWorkPanel(localSession.id, ".pi/plan/remote.md");
  assert.equal(local.workPanelOpen, false);
  assert.equal(local.workPanelFileRequest, null);

  const missing = fixture([], undefined);
  missing.openRemoteFileInWorkPanel(remoteSession.id, ".pi/plan/remote.md");
  assert.equal(missing.workPanelOpen, false);
  assert.equal(missing.workPanelFileRequest, null);
});

test("background remote previews retain their own panel context", () => {
  const state = fixture([localSession, remoteSession], localSession.id);
  state.openRemoteFileInWorkPanel(remoteSession.id, ".pi/plan/remote.md");
  assert.equal(state.workPanelOpen, false);
  assert.equal(state.workPanelFileRequest, null);
  assert.equal(state.workPanelContexts[remoteSession.id].open, true);
  assert.equal(state.workPanelContexts[remoteSession.id].fileRequest.remote, true);
});

test("the generic work-panel tab path still rejects remote sessions", () => {
  const state = fixture();
  state.openWorkPanelTabForSession(remoteSession.id, {
    id: "file:.pi/plan/remote.md",
    kind: "file",
    resource: ".pi/plan/remote.md",
  });
  assert.equal(state.workPanelOpen, false);
  assert.equal(state.workPanelTabs.length, 0);
  assert.equal(state.workPanelFileRequest, null);
});

test("remote Plan rendering enables read-only access while local tool access stays false", async (t) => {
  const ssr = await slotSsr(t);
  const window = {
    piDesktop: { platform: "linux", invoke: async () => ({ ok: true, data: {} }) },
    matchMedia: () => ({ matches: false }),
  };
  globalThis.window = window;
  t.after(() => { delete globalThis.window; });
  const { useAppStore } = await ssr.load("/src/stores/app-store.ts");
  const message = {
    id: "tool-submit-plan",
    role: "tool",
    content: "submitted",
    toolName: "SubmitPlan",
    toolCallId: "submit-plan",
    toolStatus: "success",
    planHistory: { proposal, superseded: false },
    toolResult: { details: { proposal } },
  };
  const state = {
    sessions: [remoteSession],
    activeSessionId: remoteSession.id,
    retainedSessionIds: [remoteSession.id],
    messages: [message],
  };
  useAppStore.setState(state);
  Object.assign(useAppStore.getInitialState(), state);
  const { ToolRow } = await ssr.load("/src/features/chat/transcript/ToolRow.tsx");
  const { TranscriptDisclosureProvider } = await ssr.load(
    "/src/features/chat/transcript/disclosure.tsx",
  );
  const html = ssr.render(
    createElement(
      TranscriptDisclosureProvider,
      null,
      createElement(ToolRow, { message }),
    ),
    { sessionId: remoteSession.id },
  );
  assert.match(html, /plan-history-artifact/);
  assert.doesNotMatch(html, /plan-history-artifact[^>]*disabled/);

  const unreadableState = {
    sessions: [
      { ...remoteSession, capabilities: { ...capabilities, canReadWorkspace: false } },
    ],
  };
  useAppStore.setState(unreadableState);
  Object.assign(useAppStore.getInitialState(), unreadableState);
  const disabled = ssr.render(
    createElement(
      TranscriptDisclosureProvider,
      null,
      createElement(ToolRow, { message }),
    ),
    { sessionId: remoteSession.id },
  );
  assert.match(disabled, /plan-history-artifact[^>]*disabled/);
});

test("the remote preview and local viewer stay behind their own request scopes", async () => {
  const planCard = await readFile(
    new URL("../src/features/chat/transcript/PlanHistoryCard.tsx", import.meta.url),
    "utf8",
  );
  const remoteWorkspace = await readFile(
    new URL("../src/components/remote/RemoteWorkspace.tsx", import.meta.url),
    "utf8",
  );
  const filesTab = await readFile(
    new URL("../src/components/workpanel/FilesTab.tsx", import.meta.url),
    "utf8",
  );
  assert.match(planCard, /useChatFilePreviewAccess/);
  assert.match(planCard, /openRemoteFileInWorkPanel/);
  assert.doesNotMatch(planCard, /canUseLocalTools/);
  assert.match(remoteWorkspace, /fileRequest\?\.remote/);
  assert.match(remoteWorkspace, /api\.remoteWorkspaceRead\(session\.id, requestedPath\)/);
  assert.match(remoteWorkspace, /<Markdown source=\{file\.read\.content \?\? ""\}/);
  assert.match(remoteWorkspace, /renderEmbeds=\{false\}/);
  assert.doesNotMatch(remoteWorkspace, /baseDir=/);
  assert.match(remoteWorkspace, /clearWorkPanelFileRequest/);
  assert.doesNotMatch(remoteWorkspace, /dismissedRequestSeq/);
  assert.match(filesTab, /if \(!fileRequest \|\| fileRequest\.remote\) return/);
});

test("dismissing a remote preview drops the stored request for that session", () => {
  const state = fixture();
  state.openRemoteFileInWorkPanel(remoteSession.id, ".pi/plan/remote.md");
  const seq = state.workPanelFileRequest.seq;
  assert.equal(state.workPanelContexts[remoteSession.id].fileRequest.seq, seq);

  // A stale dismissal (older seq) must never clear a newer request.
  state.clearWorkPanelFileRequest(remoteSession.id, seq - 1);
  state.clearWorkPanelFileRequest("remote:other", seq);
  assert.equal(state.workPanelFileRequest.seq, seq);
  assert.equal(state.workPanelContexts[remoteSession.id].fileRequest.seq, seq);

  // Dropping it clears the visible request and the per-session context, so
  // reopening the panel or switching sessions back cannot revive it.
  state.clearWorkPanelFileRequest(remoteSession.id, seq);
  assert.equal(state.workPanelFileRequest, null);
  assert.equal(state.workPanelContexts[remoteSession.id].fileRequest, null);
  assert.equal(state.workPanelContexts[remoteSession.id].open, true);
});

test("a dismissed background remote preview leaves its own context empty", () => {
  const state = fixture([localSession, remoteSession], localSession.id);
  state.openRemoteFileInWorkPanel(remoteSession.id, ".pi/plan/remote.md");
  const seq = state.workPanelContexts[remoteSession.id].fileRequest.seq;
  assert.equal(state.workPanelFileRequest, null);

  state.clearWorkPanelFileRequest(remoteSession.id, seq);
  assert.equal(state.workPanelContexts[remoteSession.id].fileRequest, null);
});

test("clearing a remote request never touches a local file request", () => {
  const localRequest = { path: "src/app.ts", seq: 4 };
  const state = fixture([localSession], localSession.id);
  state.workPanelFileRequest = localRequest;
  state.clearWorkPanelFileRequest(localSession.id, 4);
  assert.equal(state.workPanelFileRequest, localRequest);
});
