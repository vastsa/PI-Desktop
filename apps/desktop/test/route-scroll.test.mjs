import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const pagePaths = [
  "../src/pages/PluginsPage.tsx",
  "../src/pages/ScheduledPage.tsx",
];

const [stylesSource, ...pageSources] = await Promise.all([
  loadStyles(),
  ...pagePaths.map((path) => readFile(new URL(path, import.meta.url), "utf8")),
]);

test("destination pages use a route scroller instead of the chat transcript scroller", () => {
  for (const [index, source] of pageSources.entries()) {
    assert.match(source, /className="route-scroll"/, pagePaths[index]);
    assert.doesNotMatch(source, /thread-scroll/, pagePaths[index]);
  }

  const routeRule = stylesSource.match(/\.route-scroll\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(routeRule, /overflow:\s*auto;/);
  assert.match(routeRule, /scrollbar-gutter:\s*stable;/);
  assert.doesNotMatch(routeRule, /mask-image/);

  const threadRule = stylesSource.match(/(?:^|\n)\.thread-scroll\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.doesNotMatch(threadRule, /mask-image/);
  assert.match(threadRule, /background:\s*var\(--ds-bg-primary\);/);

  const pluginThreadRule =
    stylesSource.match(/:root\[data-plugin-theme\] \.thread-scroll\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(pluginThreadRule, /background:\s*transparent;/);
  assert.match(pluginThreadRule, /-webkit-mask-image:/);
  assert.match(pluginThreadRule, /mask-image:/);

  const messageRowRule = stylesSource.match(/(?:^|\n)\.message-row\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.doesNotMatch(messageRowRule, /content-visibility:\s*auto/);
  const activityGroupRule =
    stylesSource.match(/(?:^|\n)\.tool-activity-group\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.doesNotMatch(activityGroupRule, /content-visibility:\s*auto/);

  const dockScrimRule =
    stylesSource.match(/\.composer-dock-docked::before\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(dockScrimRule, /linear-gradient\([\s\S]*?var\(--ds-bg-primary\)/);
  assert.match(dockScrimRule, /pointer-events:\s*none;/);

  const pluginDockScrimRule =
    stylesSource.match(
      /:root\[data-plugin-theme\] \.composer-dock-docked::before\s*\{[\s\S]*?\n\}/,
    )?.[0] ?? "";
  assert.match(pluginDockScrimRule, /display:\s*none;/);
});
