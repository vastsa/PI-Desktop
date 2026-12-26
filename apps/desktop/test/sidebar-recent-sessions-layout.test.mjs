import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const desktopRoot = fileURLToPath(new URL("..", import.meta.url));
const read = (relativePath) => readFileSync(`${desktopRoot}${relativePath}`, "utf8");
const sidebar = read("src/components/Sidebar.tsx");
const section = read("src/components/SidebarRecentSessionsSection.tsx");
const layoutHook = read("src/features/sessions/useSidebarRecentSessionsLayout.ts");
const familyPages = read("src/features/sessions/useSidebarFamilyPages.ts");

test("the Recent sessions header always offers folding", () => {
  assert.match(sidebar, /<SidebarRecentSessionsSection\b/);
  assert.match(sidebar, /collapsed=\{recentSessionsCollapsed\}/);
  assert.match(sidebar, /onToggleCollapsed=\{toggleRecentSessionsCollapsed\}/);
  assert.match(section, /data-action="toggle-recent-sessions-collapse"/);
  assert.match(section, /aria-expanded=\{!collapsed\}/);
  assert.match(
    section,
    /sidebar-disclosure-icon \$\{collapsed \? "collapsed" : ""\}/,
  );
});

test("fold and height are remembered renderer-locally, never as host settings", () => {
  assert.match(layoutHook, /useState<SidebarRecentLayout>\(loadSidebarRecentLayout\)/);
  assert.match(layoutHook, /saveSidebarRecentLayout\(next\)/);
  assert.doesNotMatch(layoutHook, /api\.setSettings|useAppStore/);
  assert.match(sidebar, /listHeight=\{recentLayout\.height\} onResize=\{recentLayout\.resize\}/);
});

test("a folded section renders no rows and no handle", () => {
  assert.match(section, /\{collapsed \? null : \(/);
  assert.match(section, /const resizable = !fill && !collapsed && rows !== null/);
  assert.match(section, /data-action="recent-sessions-load-more"/);
  assert.match(sidebar, /recentCollapsed: recentSessionsCollapsed/);
  assert.match(familyPages, /recentCollapsed\s*\n?\s*\?[\s\S]{0,140}visibleSessions: \[\]/);
});

test("the handle is a keyboard-reachable separator", () => {
  assert.match(section, /role="separator"/);
  assert.match(section, /aria-label=\{t\("nav\.resizeRecentSessions"\)\}/);
  assert.match(section, /tabIndex=\{0\}/);
  assert.match(section, /onKeyDown=\{resizeByKey\}/);
});

test("the retired page-size setting is gone from Settings", () => {
  const appearance = read("src/features/settings/pages/AppearanceSettings.tsx");
  const search = read("src/lib/settings-search.ts");
  const retired = read("src/lib/retired-settings.ts");
  assert.doesNotMatch(appearance, /recentSessionsPageSize|sidebarRecentSessionsPageSize/);
  assert.doesNotMatch(search, /sidebarRecentSessionsPageSize/);
  assert.match(retired, /"recentSessionsPageSize"/);
});

// The direct archive control must not live in the hover-only sort toolbar.
test("archived entries have a direct visible toggle outside the Recent body", () => {
  const control = sidebar.match(/<Button[\s\S]*?data-action="toggle-archive-visibility"[\s\S]*?<\/Button>/)?.[0] ?? "";
  assert.match(control, /aria-pressed=\{showArchived\}/);
  assert.match(control, /toggleShowArchived\(false\)/);
  assert.match(control, /nav\.showArchived/);
  assert.ok(sidebar.indexOf('data-action="toggle-archive-visibility"') > sidebar.indexOf('data-action="session-sort"'));
  assert.doesNotMatch(control, /sidebar-toolbar-button/);
});
