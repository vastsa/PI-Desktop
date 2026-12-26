import assert from "node:assert/strict";
import test from "node:test";
import {
  groupSidebarSessions,
  getGlobalPinnedSessions,
  hasRevealableSidebarArchive,
  normalizeProjectPath,
  projectPathsForNewSessions,
  sessionMatchesProject,
} from "../src/lib/sidebar-session-groups.ts";

function session(overrides) {
  return {
    id: "session-1",
    title: "Session",
    projectPath: undefined,
    mode: "agent",
    createdAt: "2026-07-25T10:00:00.000Z",
    updatedAt: "2026-07-25T11:00:00.000Z",
    ...overrides,
  };
}

test("shows only the current project and path-less temporary sessions", () => {
  const groups = groupSidebarSessions(
    [
      session({ id: "current", projectPath: "/work/current" }),
      session({ id: "other", projectPath: "/work/other" }),
      session({ id: "temporary" }),
    ],
    "/work/current/",
  );

  assert.deepEqual(
    groups.projectSessions.map((item) => item.id),
    ["current"],
  );
  assert.deepEqual(
    groups.temporarySessions.map((item) => item.id),
    ["temporary"],
  );
});

test("normalizes separators and trailing slashes for project matching", () => {
  assert.equal(normalizeProjectPath("C:\\work\\project\\"), "C:/work/project");
  assert.equal(
    sessionMatchesProject(session({ projectPath: "C:\\work\\project" }), "C:/work/project/"),
    true,
  );
});

test("strips Windows extended-length path prefix", () => {
  // Forward-slash variant stored by older DB versions
  assert.equal(normalizeProjectPath("//?/C:/Users/mi/project"), "C:/Users/mi/project");
  assert.equal(normalizeProjectPath("//?/D:/work/app"), "D:/work/app");
  // Backslash variant from canonicalize
  assert.equal(normalizeProjectPath("\\\\?\\C:\\Users\\mi\\project"), "C:/Users/mi/project");
  // Drive-root path (trailing slash preserved as single slash)
  assert.equal(normalizeProjectPath("//?/C:/"), "C:/");
  assert.equal(normalizeProjectPath("\\\\?\\C:\\"), "C:/");
  assert.equal(normalizeProjectPath("//?/UNC/server/share"), "//server/share");
  assert.equal(normalizeProjectPath("\\\\?\\unc\\Server\\Share\\"), "//Server/Share");
  assert.equal(normalizeProjectPath("//?/Volume{test}/"), "//?/Volume{test}");
  assert.equal(normalizeProjectPath("C:////"), "C:/");
  assert.equal(normalizeProjectPath("/"), "/");
  assert.equal(normalizeProjectPath("remote-project:Mixed"), "remote-project:Mixed");
  assert.equal(sessionMatchesProject(session({ projectPath: "//?/UNC/nas/repo" }), "\\\\nas\\repo"), true);
});

test("treats blank project paths as temporary", () => {
  const groups = groupSidebarSessions(
    [session({ id: "blank", projectPath: "   " }), session({ id: "missing" })],
    "/work/current",
  );

  assert.deepEqual(
    groups.temporarySessions.map((item) => item.id),
    ["blank", "missing"],
  );
});

test("finds only newly imported project-bound sessions", () => {
  assert.deepEqual(
    projectPathsForNewSessions(
      [session({ id: "existing", projectPath: "/work/archived" })],
      [
        session({ id: "existing", projectPath: "/work/archived" }),
        session({ id: "new-a", projectPath: "/work/archived/" }),
        session({ id: "new-b", projectPath: "C:\\work\\new" }),
        session({ id: "temporary", projectPath: " " }),
      ],
    ),
    ["/work/archived", "C:/work/new"],
  );
});

test("global pins include closed projects and temporary sessions", () => {
  const sessions = [
    session({ id: "today", projectPath: "/open", updatedAt: "2026-09-13T01:00:00Z" }),
    session({ id: "old-pin", projectPath: "/open", updatedAt: "2025-01-01T00:00:00Z" }),
    session({ id: "closed-pin", projectPath: "/closed", updatedAt: "2024-01-01T00:00:00Z" }),
    session({ id: "temporary-pin" }),
  ];
  const meta = Object.fromEntries(sessions.slice(1).map((row) => [row.id, { pinned: true }]));
  const pins = getGlobalPinnedSessions(sessions, meta, {}, false);
  assert.deepEqual(
    pins.map((row) => row.id),
    ["old-pin", "closed-pin", "temporary-pin"],
  );
  const ids = new Set(pins.map((row) => row.id));
  const rendered = [...pins, ...sessions.filter((row) => !ids.has(row.id))].map((row) => row.id);
  assert.deepEqual(rendered, ["old-pin", "closed-pin", "temporary-pin", "today"]);
  assert.equal(new Set(rendered).size, sessions.length);
  assert.equal(sessions[1].projectPath, "/open", "pinning must not rebind a conversation");
});

test("global pins honor session and project archives including normalized paths", () => {
  const sessions = [
    session({ id: "visible", projectPath: "/open" }),
    session({ id: "session-archived" }),
    session({ id: "project-archived", projectPath: "C:\\work\\archived\\" }),
    session({ id: "legacy", pinned: true, archived: true }),
  ];
  const meta = {
    visible: { pinned: true },
    "session-archived": { pinned: true, archived: true },
    "project-archived": { pinned: true },
  };
  const projects = { "C:/work/archived": { archived: true } };
  assert.deepEqual(
    getGlobalPinnedSessions(sessions, meta, projects, false).map((row) => row.id),
    ["visible"],
  );
  assert.equal(getGlobalPinnedSessions(sessions, meta, projects, true).length, 4);
  assert.equal(
    getGlobalPinnedSessions([], meta, projects, false).length,
    0,
    "stale preferences cannot restore deleted rows",
  );
  assert.equal(
    getGlobalPinnedSessions(sessions, { ...meta, visible: { pinned: false } }, projects, false)
      .length,
    0,
  );
});

test("archive entry follows revealable sidebar sources, not all historical sessions", () => {
  const archive = (rows, overrides = {}) => hasRevealableSidebarArchive({
    sessions: rows,
    sessionMeta: {},
    projectMeta: {},
    openProjectPaths: ["/open", "/empty"],
    workspacePath: "/active",
    showRecent: true,
    showProjects: true,
    showPinned: true,
    ...overrides,
  });
  const closed = session({ id: "closed", projectPath: "/closed", archived: true });
  const temp = session({ id: "temp", archived: true });
  const retained = session({ id: "retained", projectPath: "/open/", archived: true });
  const active = session({ id: "active", projectPath: "/active", archived: true });
  const remote = session({
    id: "remote:host:session", source: "remote", remoteHostKey: "host", remoteProjectId: "project",
    projectPath: "/remote", archived: true,
  });
  assert.equal(archive([]), false);
  assert.equal(archive([closed]), false);
  assert.equal(archive([closed], { sessionMeta: { closed: { pinned: true } } }), true);
  assert.equal(archive([closed], { showPinned: false, sessionMeta: { closed: { pinned: true } } }), false);
  assert.equal(archive([temp]), true);
  assert.equal(archive([temp], { showRecent: false }), false);
  assert.equal(archive([retained]), true);
  assert.equal(archive([active]), true);
  assert.equal(archive([retained], { showRecent: false, showProjects: false }), false);
  assert.equal(archive([remote]), true);
  assert.equal(archive([remote], { showProjects: false }), false);
  assert.equal(archive([session({ archived: true, scheduledRun: true })]), false);
  assert.equal(archive([], { projectMeta: { "/empty": { archived: true } } }), true);
  assert.equal(archive([], { projectMeta: { "/active": { archived: true } } }), true);
  assert.equal(archive([], { projectMeta: { "/closed": { archived: true } } }), false);
  assert.equal(archive([], { showProjects: false, projectMeta: { "/empty": { archived: true } } }), false);
  const closedPin = session({ id: "closed-pin", pinned: true, projectPath: "/closed" });
  assert.equal(archive([closedPin], { projectMeta: { "/closed": { archived: true } } }), true);
});
