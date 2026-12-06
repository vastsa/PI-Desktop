import assert from "node:assert/strict";
import test from "node:test";
import {
  getVisibleRecentSessions,
  nextRecentSessionsLimit,
  RECENT_SESSIONS_INITIAL_COUNT,
  RECENT_SESSIONS_PAGE_SIZE,
  selectRecentSessions,
} from "../src/lib/sidebar-recent-sessions.ts";

const at = (minutes) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();

test("recent sessions merge project and temporary chats newest first, without pins", () => {
  const sessions = [
    { id: "project-old", projectPath: "/a", updatedAt: at(1) },
    { id: "temporary-new", projectPath: null, updatedAt: at(9) },
    { id: "project-new", projectPath: "/b", updatedAt: at(5) },
    { id: "pinned", projectPath: "/a", updatedAt: at(10) },
    { id: "undated", projectPath: null },
  ];
  assert.deepEqual(
    selectRecentSessions(sessions, new Set(["pinned"])).map((s) => s.id),
    ["temporary-new", "project-new", "project-old", "undated"],
  );
  assert.deepEqual(sessions[0].id, "project-old", "input order is untouched");
});

test("the selected composing slot leads recent history without reordering other rows (#2405)", () => {
  // B is the selected empty task; A received a newer background update.
  const sessions = [
    { id: "a-background", updatedAt: at(9) },
    { id: "b-composing", updatedAt: at(2) },
    { id: "c-other-empty", updatedAt: at(1) },
  ];
  assert.deepEqual(
    selectRecentSessions(sessions, new Set(), "b-composing").map((s) => s.id),
    ["b-composing", "a-background", "c-other-empty"],
  );
  assert.deepEqual(
    selectRecentSessions(sessions, new Set()).map((s) => s.id),
    ["a-background", "b-composing", "c-other-empty"],
    "without the lead, ordinary updated-time order is unchanged",
  );
  assert.deepEqual(
    selectRecentSessions(sessions, new Set(["b-composing"]), "b-composing").map((s) => s.id),
    ["a-background", "c-other-empty"],
    "a pinned row stays in the Pinned section",
  );
  assert.deepEqual(
    selectRecentSessions(sessions, new Set(), "not-listed").map((s) => s.id),
    ["a-background", "b-composing", "c-other-empty"],
    "a lead outside the list changes nothing",
  );
});

test("recent sessions start with ten roots and grow by ten per Load more", () => {
  assert.equal(RECENT_SESSIONS_INITIAL_COUNT, 10);
  assert.equal(RECENT_SESSIONS_PAGE_SIZE, 10);
  const ids = Array.from({ length: 30 }, (_, index) => `s-${index}`);

  let limit = RECENT_SESSIONS_INITIAL_COUNT;
  let page = getVisibleRecentSessions(ids, limit);
  assert.deepEqual(page.visibleSessions, ids.slice(0, 10));
  assert.equal(page.nextPageCount, 10);

  limit = nextRecentSessionsLimit(limit);
  page = getVisibleRecentSessions(ids, limit);
  assert.equal(page.visibleSessions.length, 20);
  assert.equal(page.nextPageCount, 10);

  limit = nextRecentSessionsLimit(limit);
  page = getVisibleRecentSessions(ids, limit);
  assert.equal(page.visibleSessions.length, 30);
  assert.equal(page.nextPageCount, 0);

  assert.equal(getVisibleRecentSessions(ids.slice(0, 12), 10).nextPageCount, 2);
});
