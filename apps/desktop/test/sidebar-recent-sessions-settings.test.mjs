import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Wiring for the sidebar's Recent sessions preferences (#2714, #2706 / #2811).
 *
 * The row math is covered in `sidebar-recent-sessions.test.mjs`; this file
 * checks that the section actually reads those values: the setting says whether
 * the heading may fold at all, folding itself is view state, the list sizes its
 * page from the setting, and a folded section stops computing rows.
 */
const desktopRoot = fileURLToPath(new URL("..", import.meta.url));
const read = (relativePath) => readFileSync(`${desktopRoot}${relativePath}`, "utf8");
const sidebar = read("src/components/Sidebar.tsx");
const section = read("src/components/SidebarRecentSessionsSection.tsx");
const settingsHook = read("src/features/sessions/useSidebarRecentSessionsSettings.ts");
const familyPages = read("src/features/sessions/useSidebarFamilyPages.ts");

test("the Recent sessions header folds only while the permission allows it", () => {
  assert.match(sidebar, /<SidebarRecentSessionsSection\b/);
  assert.match(sidebar, /collapsed=\{recentSessionsCollapsed\}/);
  assert.match(sidebar, /foldable=\{recentSessionsFoldable\}/);
  assert.match(sidebar, /onToggleCollapsed=\{toggleRecentSessionsCollapsed\}/);
  // Folding exists only behind the permission: the disclosure is conditional,
  // and without it the heading is a plain caption with no chevron.
  assert.match(section, /\{foldable \? \(/);
  assert.match(section, /className="sidebar-list-disclosure is-static"/);
  assert.match(section, /data-action="toggle-recent-sessions-collapse"/);
  assert.match(section, /aria-expanded=\{!collapsed\}/);
  assert.match(
    section,
    /sidebar-disclosure-icon \$\{collapsed \? "collapsed" : ""\}/,
  );
});

test("the permission is a setting; the fold is view state", () => {
  assert.match(settingsHook, /resolveRecentSessionsFoldable\(/);
  assert.match(settingsHook, /settings\?\.sidebarRecentSessionsFoldable/);
  // Folding no longer writes the settings document.
  assert.doesNotMatch(settingsHook, /api\.setSettings/);
  assert.doesNotMatch(settingsHook, /sidebarRecentSessionsCollapsed/);
  // Turning the permission off cannot leave the list folded with no way back.
  assert.match(settingsHook, /if \(!foldable\) setFolded\(false\);/);
  assert.match(settingsHook, /const collapsed = foldable && folded;/);
});

test("a folded section renders no rows at all", () => {
  // Not `hidden`/`inert` on a mounted list: the body does not render, so there
  // is nothing for a screen reader or Tab to reach.
  assert.match(section, /\{foldable && collapsed \? null : \(/);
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
    // One normalizer, so range, rounding and the fold permission cannot drift.
    assert.match(source, /normalizeRecentSessionsPreferences\(/, label);
    // These two fields never block a settings read or save.
    assert.doesNotMatch(
      source,
      /recentSessionsPageSize is invalid|sidebarRecentSessionsFoldable is invalid/,
      label,
    );
  }
});

test("the Settings rows live in Appearance, not in the module visibility list", () => {
  const appearance = read("src/features/settings/pages/AppearanceSettings.tsx");
  const modules = read("src/components/settings/SidebarModulesSettings.tsx");

  assert.match(appearance, /t\("settings\.sidebarRecentSessionsPageSize"\)/);
  assert.match(appearance, /t\("settings\.sidebarRecentSessionsFoldable"\)/);
  assert.match(appearance, /saveSettings\(\{ recentSessionsPageSize: next \}\)/);
  // The switch defaults to on: only an explicit `false` turns it off.
  assert.match(appearance, /checked=\{settings\.sidebarRecentSessionsFoldable !== false\}/);
  assert.match(appearance, /sidebarRecentSessionsFoldable:/);
  // Module visibility answers a different question and keeps its own list.
  assert.doesNotMatch(modules, /recentSessionsPageSize|sidebarRecentSessionsFoldable/);
});
