import assert from "node:assert/strict";
import test from "node:test";
import {
  getVisibleRecentSessions,
  nextRecentSessionsLimit,
  RECENT_SESSIONS_INITIAL_COUNT,
  RECENT_SESSIONS_PAGE_SIZE,
  selectRecentSessions,
} from "../src/lib/sidebar-recent-sessions.ts";
import {
  normalizeRecentSessionsPreferences,
  resolveRecentSessionsFoldable,
} from "../src/lib/sidebar-recent-sessions-settings.ts";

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

test("recent sessions start with ten roots and grow by ten per Load more by default", () => {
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

test("a configured page size sets the first page and every Load more step (#2714)", () => {
  const ids = Array.from({ length: 12 }, (_, index) => `s-${index}`);

  let limit = 3;
  let page = getVisibleRecentSessions(ids, limit, 3);
  assert.deepEqual(page.visibleSessions, ids.slice(0, 3));
  assert.equal(page.nextPageCount, 3);

  limit = nextRecentSessionsLimit(limit, 3);
  page = getVisibleRecentSessions(ids, limit, 3);
  assert.deepEqual(page.visibleSessions, ids.slice(0, 6));
  assert.equal(page.nextPageCount, 3);

  // The last page never advertises more rows than are left.
  page = getVisibleRecentSessions(ids, 12, 3);
  assert.equal(page.visibleSessions.length, 12);
  assert.equal(page.nextPageCount, 0);
  assert.equal(getVisibleRecentSessions(ids, 9, 3).nextPageCount, 3);

  const wide = getVisibleRecentSessions(ids, 5, 5);
  assert.equal(wide.visibleSessions.length, 5);
  assert.equal(wide.nextPageCount, 5);
  assert.equal(nextRecentSessionsLimit(5, 5), 10);
});

test("an unusable page size falls back to the released ten-row page", () => {
  const ids = Array.from({ length: 30 }, (_, index) => `s-${index}`);

  for (const unusable of [undefined, null, "12", Number.NaN, Infinity, 0, 2, 51, -5]) {
    const page = getVisibleRecentSessions(ids, 10, unusable);
    assert.equal(page.nextPageCount, RECENT_SESSIONS_PAGE_SIZE, String(unusable));
    assert.equal(nextRecentSessionsLimit(10, unusable), 20, String(unusable));
  }

  // In-range fractional values round instead of falling back.
  assert.equal(getVisibleRecentSessions(ids, 4, 4.4).nextPageCount, 4);
  assert.equal(nextRecentSessionsLimit(0, 4.6), 5);
});

test("folding is allowed unless it is explicitly forbidden", () => {
  // Absent, unusable, or older values keep the released fold control.
  for (const unset of [undefined, null, true, 0, "false", 1, {}]) {
    assert.equal(resolveRecentSessionsFoldable(unset), true, String(unset));
  }
  assert.equal(resolveRecentSessionsFoldable(false), false);
});

test("the shared settings normalizer fills both fields from one unusable document", () => {
  assert.deepEqual(normalizeRecentSessionsPreferences({}), {
    recentSessionsPageSize: RECENT_SESSIONS_PAGE_SIZE,
    sidebarRecentSessionsFoldable: true,
  });
  assert.deepEqual(normalizeRecentSessionsPreferences(null), {
    recentSessionsPageSize: RECENT_SESSIONS_PAGE_SIZE,
    sidebarRecentSessionsFoldable: true,
  });
  assert.deepEqual(
    normalizeRecentSessionsPreferences({
      recentSessionsPageSize: 12,
      sidebarRecentSessionsFoldable: false,
    }),
    { recentSessionsPageSize: 12, sidebarRecentSessionsFoldable: false },
  );
  // Out-of-range and non-numeric values read as the default; the permission
  // only goes away on an explicit `false`.
  assert.deepEqual(
    normalizeRecentSessionsPreferences({
      recentSessionsPageSize: 4000,
      sidebarRecentSessionsFoldable: "yes",
    }),
    {
      recentSessionsPageSize: RECENT_SESSIONS_PAGE_SIZE,
      sidebarRecentSessionsFoldable: true,
    },
  );
});
