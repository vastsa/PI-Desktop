import assert from "node:assert/strict";
import test from "node:test";
import {
  groupSidebarSessions,
  getGlobalPinnedSessions,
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
  // Non-drive UNC paths are left intact (stripped of leading slashes by the normalize logic)
  assert.equal(normalizeProjectPath("//?/UNC/server/share"), "//?/UNC/server/share");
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

test("matches local Windows project paths after slash normalization only", () => {
  const windowsSession = session({ projectPath: "C:\\Software\\AI" });
  assert.equal(sessionMatchesProject(windowsSession, "C:/Software/AI/"), true);
  assert.equal(sessionMatchesProject(windowsSession, "C:\\SoftWare\\AI"), false);
  assert.equal(sessionMatchesProject(windowsSession, "C:/software/ai/"), false);

  const groups = groupSidebarSessions(
    [
      session({ id: "software", projectPath: "C:\\Software\\AI" }),
      session({ id: "other", projectPath: "C:\\Software\\Other" }),
    ],
    "C:/Software/AI",
  );
  assert.deepEqual(groups.projectSessions.map((item) => item.id), ["software"]);
});

test("does not treat remote sessions as members of a local project", () => {
  assert.equal(
    sessionMatchesProject(
      session({ projectPath: "C:\\Software\\AI", source: "remote", id: "remote:1" }),
      "C:\\Software\\AI",
    ),
    false,
  );
});

test("keeps case-sensitive remote project identities distinct", () => {
  assert.equal((normalizeProjectPath("remote-project:alpha") === normalizeProjectPath("remote-project:Alpha")), false);
  assert.equal(normalizeProjectPath("remote-project:Alpha"), "remote-project:Alpha");
  assert.equal((normalizeProjectPath("remote::[\"Host\",\"p1\"]") === normalizeProjectPath("remote::[\"host\",\"p1\"]")), false);
  assert.equal(normalizeProjectPath("remote::[\"Host\",\"p1\"]"), "remote::[\"Host\",\"p1\"]");
});

test("keeps case-sensitive local paths independent", () => {
  assert.equal((normalizeProjectPath("/srv/App") === normalizeProjectPath("/srv/app")), false);
  assert.equal(normalizeProjectPath("/srv/App"), "/srv/App");
  assert.equal(normalizeProjectPath("/srv/app"), "/srv/app");
  assert.equal(sessionMatchesProject(session({ projectPath: "/srv/App" }), "/srv/app"), false);

  const groups = groupSidebarSessions(
    [
      session({ id: "upper", projectPath: "/srv/App" }),
      session({ id: "lower", projectPath: "/srv/app" }),
    ],
    "/srv/App",
  );
  assert.deepEqual(groups.projectSessions.map((item) => item.id), ["upper"]);
});

test("does not fold WSL or case-sensitive NTFS identities by prefix", () => {
  assert.equal(
    (normalizeProjectPath("//wsl.localhost/Ubuntu/home/demo/App") === normalizeProjectPath("//wsl.localhost/Ubuntu/home/demo/app",)),
    false,
  );
  assert.equal(
    normalizeProjectPath("//wsl.localhost/Ubuntu/home/demo/App"),
    "//wsl.localhost/Ubuntu/home/demo/App",
  );
  assert.equal(
    normalizeProjectPath("//wsl.localhost/Ubuntu/home/demo/app"),
    "//wsl.localhost/Ubuntu/home/demo/app",
  );
  assert.equal((normalizeProjectPath("C:/Projects/App") === normalizeProjectPath("C:/Projects/app")), false);
  assert.equal(normalizeProjectPath("C:/Projects/App"), "C:/Projects/App");
  assert.equal(normalizeProjectPath("C:\\Software\\AI"), "C:/Software/AI");
  assert.equal((normalizeProjectPath("C:\\Software\\AI") === normalizeProjectPath("C:/Software/AI/")), true);
  // Persistence keys keep the original case and do not follow the locale.
  assert.equal("I".toLocaleLowerCase("tr"), "ı");
  assert.equal(normalizeProjectPath("C:/AI"), "C:/AI");
});
