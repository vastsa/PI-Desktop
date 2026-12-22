import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_VISIBLE_SESSION_COUNT,
  buildProjectIndex,
  countProjectSessions,
  displayedProjectSessions,
  filterArchiveItems,
  groupArchiveRows,
  neighborPath,
  nextArchiveOpenPath,
  projectBucket,
  projectDeletionPaths,
  projectMatchesQuery,
  sessionMatchesIndexProject,
  sessionMatchesQuery,
  sessionTimestamp,
  shortenPath,
} from "../src/lib/project-archive.ts";

test("the archive never hides archived rows behind a filter", () => {
  const grouped = groupArchiveRows(
    [
      {
        path: "/a",
        name: "A",
        openedAt: 3,
        groupId: "a",
        roots: [{ path: "/a", name: "A", position: 0 }],
        legacy: false,
        pinned: true,
      },
      {
        path: "/b",
        name: "B",
        openedAt: 2,
        groupId: "b",
        roots: [{ path: "/b", name: "B", position: 0 }],
        legacy: false,
      },
      {
        path: "/c",
        name: "C",
        openedAt: 1,
        groupId: "c",
        roots: [{ path: "/c", name: "C", position: 0 }],
        legacy: false,
        archived: true,
      },
    ],
    "recent",
  );
  assert.deepEqual(
    grouped.map((group) => [group.id, group.rows.map((row) => row.path)]),
    [
      ["pinned", ["/a"]],
      ["projects", ["/b"]],
      ["archived", ["/c"]],
    ],
  );
  assert.equal(projectBucket({ archived: true, pinned: true, path: "/c", name: "C", openedAt: 0, groupId: "c", roots: [], legacy: false }), "archived");
});

test("search keeps a project when a session title matches", () => {
  const items = [
    {
      path: "/repo",
      name: "repo",
      openedAt: 1,
      groupId: "g",
      roots: [{ path: "/repo", name: "repo", position: 0 }],
      legacy: false,
    },
    {
      path: "/other",
      name: "other",
      openedAt: 2,
      groupId: "o",
      roots: [{ path: "/other", name: "other", position: 0 }],
      legacy: false,
    },
  ];
  const sessions = [
    {
      id: "s1",
      title: "Fix notarization",
      projectPath: "/repo",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  ];
  const filtered = filterArchiveItems(items, sessions, "notarization");
  assert.deepEqual(
    filtered.map((item) => item.path),
    ["/repo"],
  );
  assert.equal(projectMatchesQuery(items[0], "notarization"), false);
  assert.equal(sessionMatchesQuery(sessions[0], "notarization"), true);
  assert.equal(sessionMatchesIndexProject(sessions[0], items[0]), true);
  const shown = displayedProjectSessions(sessions, items[0], "notarization");
  assert.equal(shown.sessionSearchMatch, true);
  assert.equal(shown.displayed[0]?.id, "s1");
});

test("the arrow keys walk the rows the user can see", () => {
  const rows = [
    { path: "/a", name: "A", openedAt: 1, groupId: "a", roots: [], legacy: false },
    { path: "/b", name: "B", openedAt: 2, groupId: "b", roots: [], legacy: false },
  ];
  assert.equal(neighborPath(rows, "/a", 1), "/b");
  assert.equal(neighborPath(rows, "/b", 1), "/b");
  assert.equal(neighborPath(rows, "/b", -1), "/a");
  // With nothing open yet the first key press lands on the first row, either
  // direction, and an empty index has nowhere to go.
  assert.equal(neighborPath(rows, null, 1), "/a");
  assert.equal(neighborPath(rows, null, -1), "/a");
  assert.equal(neighborPath([], null, 1), null);
});

test("the index merges durable groups ahead of recents and session seeds", () => {
  const items = buildProjectIndex({
    durableProjects: [
      {
        id: "g1",
        name: "Desktop",
        primaryPath: "/Users/lan/PI-Desktop",
        roots: [
          { path: "/Users/lan/PI-Desktop", name: "PI-Desktop", position: 0 },
          { path: "/Users/lan/docs", name: "docs", position: 1 },
        ],
        lastOpenedAt: 10,
        pinned: false,
      },
    ],
    recents: [{ path: "/Users/lan/PI-Desktop", name: "old", openedAt: 50 }],
    sessionProjects: [{ path: "/tmp/scratch", name: "scratch", updatedAt: 20 }],
    workspace: { path: "/Users/lan/PI-Desktop", name: "Desktop" },
    projectMeta: {
      "/Users/lan/PI-Desktop": { pinned: true },
      "/tmp/scratch": { archived: true },
    },
  });
  assert.equal(items[0]?.groupId, "g1");
  assert.equal(items[0]?.pinned, true);
  assert.equal(items[0]?.name, "Desktop");
  assert.equal(items[0]?.roots.length, 2);
  assert.equal(items[1]?.archived, true);
  assert.equal(shortenPath("/Users/lan/PI-Desktop"), "~/PI-Desktop");
  assert.equal(INITIAL_VISIBLE_SESSION_COUNT, 8);
  assert.ok(sessionTimestamp("2026-01-02T00:00:00.000Z") > 0);
});

test("one row click opens that row's card and closes the open one", () => {
  // Nothing is expanded to begin with, so the first click opens a card.
  assert.equal(nextArchiveOpenPath(null, "/a"), "/a");
  // Any other row takes the open card with it.
  assert.equal(nextArchiveOpenPath("/a", "/b"), "/b");
  // Clicking the open row closes it again. This is the path the index was
  // missing: the click re-selected the row and the card stayed up.
  assert.equal(nextArchiveOpenPath("/a", "/a"), null);
  assert.equal(nextArchiveOpenPath(null, "/a"), "/a");
});

test("a shared root contributes to search and counts while its owner keeps the session rows", () => {
  const owner = {
    id: "owner", name: "Owner", primaryPath: "/shared", lastOpenedAt: 0,
    roots: [{ path: "/shared", name: "Shared", position: 0 }],
  };
  const borrower = {
    id: "borrower", name: "Borrower", primaryPath: "/borrower", lastOpenedAt: 0,
    roots: [
      { path: "/borrower", name: "Borrower", position: 0 },
      { path: "/shared", name: "Shared", position: 1 },
    ],
  };
  const sharedSession = { id: "s1", title: "Find this conversation", projectPath: "/shared" };
  const sessions = [sharedSession];
  for (const durableProjects of [[borrower, owner], [owner, borrower]]) {
    const items = buildProjectIndex({
      durableProjects, recents: [], sessionProjects: [{ path: "/shared", updatedAt: 50 }],
      projectMeta: {},
    });
    const ownerItem = items.find((item) => item.groupId === owner.id);
    const borrowerItem = items.find((item) => item.groupId === borrower.id);
    assert.equal(ownerItem.openedAt, 50);
    assert.equal(borrowerItem.openedAt, 0);
    assert.equal(countProjectSessions(items, sessions).get("/borrower"), 1);
    assert.equal(filterArchiveItems(items, sessions, "Find this conversation").length, 2);
    assert.equal(filterArchiveItems(items, [], "/shared").length, 2);
    const owned = projectDeletionPaths(ownerItem, durableProjects);
    const borrowed = projectDeletionPaths(borrowerItem, durableProjects);
    assert.deepEqual([...borrowed], ["/borrower"]);
    assert.deepEqual(displayedProjectSessions(sessions, ownerItem, "", owned).displayed, sessions);
    assert.deepEqual(displayedProjectSessions(sessions, borrowerItem, "", borrowed).displayed, []);
  }
});

test("a folder two projects share without an owner keeps its chats out of both cards", () => {
  // The Host refuses to create this state with chats, so it only describes data
  // saved before that rule: the folder has no primary owner, so neither group's
  // card claims its sessions while counts and search still see the folder.
  const first = {
    id: "first", name: "First", primaryPath: "/first", lastOpenedAt: 0,
    roots: [
      { path: "/first", name: "First", position: 0 },
      { path: "/shared", name: "Shared", position: 1 },
    ],
  };
  const second = {
    id: "second", name: "Second", primaryPath: "/second", lastOpenedAt: 0,
    roots: [
      { path: "/second", name: "Second", position: 0 },
      { path: "/shared", name: "Shared", position: 1 },
    ],
  };
  const durableProjects = [first, second];
  const sessions = [{ id: "s1", title: "Ownerless conversation", projectPath: "/shared" }];
  const items = buildProjectIndex({
    durableProjects, recents: [], sessionProjects: [{ path: "/shared", name: "Shared", updatedAt: 10 }],
    projectMeta: {},
  });
  const groupItems = items.filter((item) => !item.legacy);
  assert.equal(groupItems.length, 2);
  for (const item of groupItems) {
    const owned = projectDeletionPaths(item, durableProjects);
    assert.equal(owned.has("/shared"), false);
    assert.deepEqual(displayedProjectSessions(sessions, item, "", owned).displayed, []);
  }
  // The chats stay reachable through the standalone row the folder itself gets,
  // so an ownerless shared folder never hides a conversation completely.
  const standalone = items.find((item) => item.legacy);
  assert.equal(standalone.path, "/shared");
  assert.deepEqual(
    displayedProjectSessions(sessions, standalone, "", projectDeletionPaths(standalone, durableProjects))
      .displayed,
    sessions,
  );
  assert.equal(countProjectSessions(items, sessions).get("/first"), 1);
  assert.equal(filterArchiveItems(items, sessions, "Ownerless").length, 3);
});
