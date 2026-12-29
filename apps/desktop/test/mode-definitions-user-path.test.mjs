/**
 * Modes retirement & orthogonal Base Mode UI contract (D4, D5).
 *
 * `Settings -> Modes` and `~/.pi/modes/` custom mode management were retired in
 * favor of Session Expert plugins. Deep-linking `"modes"` redirects cleanly to
 * `"behavior"`, and default mode selection exposes only `agent` and `ptc`.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  SETTINGS_NAV,
  resolveSettingsTab,
} = await import("../src/lib/settings-search.ts");

test("Settings -> Modes is retired and deep links redirect to behavior", () => {
  const allTabs = SETTINGS_NAV.map((entry) => entry.id);
  assert.equal(allTabs.includes("modes"), false, "modes tab must not appear in Settings nav");
  assert.equal(resolveSettingsTab("modes"), "behavior");
});

test("AgentBehaviorSettings restricts defaultMode to orthogonal Base Modes (agent | ptc)", async () => {
  const source = await readFile(
    new URL("../src/features/settings/pages/AgentBehaviorSettings.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /value: "agent"/);
  assert.match(source, /value: "ptc"/);
  assert.doesNotMatch(source, /value: "plan"/);
  assert.doesNotMatch(source, /value: "goal"/);
});
