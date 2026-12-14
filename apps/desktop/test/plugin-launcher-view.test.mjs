import assert from "node:assert/strict";
import test from "node:test";

import {
  formatLauncherShortcut,
  resolveLauncherBrowseView,
  resolveLauncherShortcutPlatform,
} from "../src/lib/launcher-view.ts";

test("formatLauncherShortcut resolves default bindings per platform", () => {
  assert.equal(formatLauncherShortcut(undefined, "darwin"), "⌥ Space");
  assert.equal(formatLauncherShortcut(undefined, "win32"), "Alt + Space");
  assert.equal(formatLauncherShortcut(undefined, "linux"), "Alt + Space");
});

test("formatLauncherShortcut reflects customized openPluginLauncher bindings", () => {
  assert.equal(
    formatLauncherShortcut({ openPluginLauncher: "Mod+Shift+L" }, "win32"),
    "Ctrl + Shift + L",
  );
  assert.equal(
    formatLauncherShortcut({ openPluginLauncher: "Mod+Shift+L" }, "linux"),
    "Ctrl + Shift + L",
  );
  assert.equal(
    formatLauncherShortcut({ openPluginLauncher: "Mod+Shift+L" }, "darwin"),
    "⌘ ⇧ L",
  );
  assert.equal(
    formatLauncherShortcut({ openPluginLauncher: "F9" }, "win32"),
    "F9",
  );
});

test("formatLauncherShortcut returns null when openPluginLauncher is unbound", () => {
  assert.equal(
    formatLauncherShortcut({ openPluginLauncher: null }, "win32"),
    null,
  );
  assert.equal(
    formatLauncherShortcut({ openPluginLauncher: null }, "darwin"),
    null,
  );
});

test("resolveLauncherShortcutPlatform normalizes platform strings", () => {
  assert.equal(resolveLauncherShortcutPlatform("darwin"), "darwin");
  assert.equal(resolveLauncherShortcutPlatform("linux"), "linux");
  assert.equal(resolveLauncherShortcutPlatform("win32"), "win32");
  assert.equal(resolveLauncherShortcutPlatform(undefined), "win32");
});

test("empty recents and pins fall back to all-plugins when launchable plugins exist", () => {
  assert.deepEqual(
    resolveLauncherBrowseView({
      searching: false,
      showAllPlugins: false,
      recentCount: 0,
      pinnedCount: 0,
      allPluginsCount: 3,
    }),
    {
      mode: "all-plugins",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: false,
    },
  );
});

test("empty state renders only when no recents, pins, or launchable plugins exist", () => {
  assert.deepEqual(
    resolveLauncherBrowseView({
      searching: false,
      showAllPlugins: false,
      recentCount: 0,
      pinnedCount: 0,
      allPluginsCount: 0,
    }),
    {
      mode: "empty",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: false,
    },
  );
});

test("All plugins button stays reachable when only pinned items exist", () => {
  assert.deepEqual(
    resolveLauncherBrowseView({
      searching: false,
      showAllPlugins: false,
      recentCount: 0,
      pinnedCount: 2,
      allPluginsCount: 4,
    }),
    {
      mode: "home",
      allPluginsActionTarget: "pinned",
      canLeaveAllPluginsView: false,
    },
  );
});

test("All plugins button attaches to recents header when recents are present", () => {
  assert.deepEqual(
    resolveLauncherBrowseView({
      searching: false,
      showAllPlugins: false,
      recentCount: 2,
      pinnedCount: 2,
      allPluginsCount: 4,
    }),
    {
      mode: "home",
      allPluginsActionTarget: "recent",
      canLeaveAllPluginsView: false,
    },
  );
  assert.deepEqual(
    resolveLauncherBrowseView({
      searching: false,
      showAllPlugins: false,
      recentCount: 2,
      pinnedCount: 0,
      allPluginsCount: 0,
    }),
    {
      mode: "home",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: false,
    },
  );
});

test("explicit all-plugins view can be left with Escape only when home has items", () => {
  assert.deepEqual(
    resolveLauncherBrowseView({
      searching: false,
      showAllPlugins: true,
      recentCount: 1,
      pinnedCount: 0,
      allPluginsCount: 4,
    }),
    {
      mode: "all-plugins",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: true,
    },
  );
  assert.deepEqual(
    resolveLauncherBrowseView({
      searching: false,
      showAllPlugins: true,
      recentCount: 0,
      pinnedCount: 1,
      allPluginsCount: 4,
    }),
    {
      mode: "all-plugins",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: true,
    },
  );
  assert.deepEqual(
    resolveLauncherBrowseView({
      searching: false,
      showAllPlugins: true,
      recentCount: 0,
      pinnedCount: 0,
      allPluginsCount: 4,
    }),
    {
      mode: "all-plugins",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: false,
    },
  );
});

test("non-empty query always switches to search mode", () => {
  assert.deepEqual(
    resolveLauncherBrowseView({
      searching: true,
      showAllPlugins: true,
      recentCount: 2,
      pinnedCount: 1,
      allPluginsCount: 4,
    }),
    {
      mode: "search",
      allPluginsActionTarget: null,
      canLeaveAllPluginsView: false,
    },
  );
});
