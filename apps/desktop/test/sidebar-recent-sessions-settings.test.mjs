import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const desktopRoot = fileURLToPath(new URL("..", import.meta.url));
const read = (relativePath) => readFileSync(`${desktopRoot}${relativePath}`, "utf8");
const sidebar = read("src/components/Sidebar.tsx");
const section = read("src/components/SidebarRecentSessionsSection.tsx");
const settingsHook = read("src/features/sessions/useSidebarRecentSessionsSettings.ts");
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

test("the fold starts expanded and remains view state", () => {
  assert.match(settingsHook, /useState\(false\)/);
  assert.doesNotMatch(settingsHook, /api\.setSettings|sidebarRecentSessionsFoldable/);
});

test("a folded section renders no rows at all", () => {
  // Not `hidden`/`inert` on a mounted list: the body does not render, so there
  // is nothing for a screen reader or Tab to reach.
  assert.match(section, /\{collapsed \? null : \(/);
  // The "load more" control only exists inside that body.
  assert.match(section, /data-action="recent-sessions-load-more"/);
  // The sidebar tells the hook, so the folded page is not computed at all.
  assert.match(sidebar, /recentCollapsed: recentSessionsCollapsed/);
  assert.match(familyPages, /recentCollapsed\s*\n?\s*\?[\s\S]{0,140}visibleSessions: \[\]/);
});

test("both the first page and Load more use the configured page size", () => {
  assert.match(settingsHook, /const pageSize = resolveRecentSessionsPageSize\(/);
  assert.match(settingsHook, /useState\(pageSize\)/);
  assert.match(settingsHook, /nextRecentSessionsLimit\(current, pageSize\)/);
  assert.match(sidebar, /pageSize: recentSessionsPageSize/);
  assert.match(familyPages, /getVisibleRecentSessions\([\s\S]{0,200}limit, pageSize\)/);
});

test("both settings normalizers share one rule for the sidebar Recent fields", () => {
  const renderer = read("src/lib/api.ts");
  const main = read("electron/main/runtime/provider-catalog.ts");

  for (const [label, source] of [
    ["renderer", renderer],
    ["main", main],
  ]) {
    assert.match(source, /normalizeRecentSessionsPreferences\(/, label);
    assert.doesNotMatch(
      source,
      /recentSessionsPageSize is invalid/,
      label,
    );
  }
});

test("the Settings rows live in Appearance, not in the module visibility list", () => {
  const appearance = read("src/features/settings/pages/AppearanceSettings.tsx");
  const modules = read("src/components/settings/SidebarModulesSettings.tsx");

  assert.match(appearance, /t\("settings\.sidebarRecentSessionsPageSize"\)/);
  assert.doesNotMatch(appearance, /sidebarRecentSessionsFoldable/);
  assert.match(appearance, /saveSettings\(\{ recentSessionsPageSize: next \}\)/);
  // Module visibility answers a different question and keeps its own list.
  assert.doesNotMatch(modules, /recentSessionsPageSize|sidebarRecentSessionsFoldable/);
});
