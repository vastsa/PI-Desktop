/**
 * Settings ▸ Remote Hosts page contract.
 *
 * Guards the direct RACP-WS inventory + on-demand Pair and Edit dialogs: no
 * legacy SSH bootstrap/password forms, no instructional copy, and the
 * destination is marked Experimental on the rail and page title.
 */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { loadStylesSync } from "./helpers/styles.mjs";
import { readSettingsSourceSync } from "./helpers/source-contracts.mjs";

const page = readFileSync(
  new URL("../src/components/settings/RemoteHostsPage.tsx", import.meta.url),
  "utf8",
);
const settingsNav = readFileSync(
  new URL("../src/lib/settings-search.ts", import.meta.url),
  "utf8",
);
const settings = readSettingsSourceSync();
const styles = loadStylesSync();

function cssRule(selector) {
  const from = styles.indexOf(`\n${selector} {`);
  assert.ok(from >= 0, `${selector} rule missing`);
  return styles.slice(from, styles.indexOf("}", from));
}

test("remote hosts puts Pair action before the inventory and opens RACP-WS dialog forms", () => {
  assert.doesNotMatch(page, /role="tablist"/);
  const actionsIndex = page.indexOf('className="settings-remote-host-add-actions"');
  const inventoryIndex = page.indexOf('className="settings-remote-host-list"');
  assert.ok(actionsIndex >= 0 && actionsIndex < inventoryIndex, "Add actions should precede the inventory");
  assert.ok(page.includes('id="remote-host-add-pair"'));
  assert.ok(page.includes('aria-haspopup="dialog"'));
  assert.ok(page.includes('id="remote-host-add-panel-pair"'));
  assert.ok(page.includes('id="remote-host-edit-panel"'));
  assert.match(page, /portalOverlay\(/);
  assert.match(page, /className="dialog settings-remote-host-add-dialog"/);
  assert.match(page, /aria-modal="true"/);
  assert.match(page, /aria-labelledby="settings-remote-host-add-dialog-title"/);
  assert.match(page, /event\.key !== "Escape"/);
  assert.match(page, /pendingFocus\.current = pairAddActionRef\.current/);
  assert.match(page, /pendingFocus\.current = null;\s+trigger\.focus\(\)/);
  assert.match(page, /api\.pairRemoteHost\(/);
  assert.match(page, /api\.updateRemoteHost\(/);
  assert.match(page, /api\.listRemoteHosts\(/);
  assert.match(page, /api\.removeRemoteHost\(/);
  assert.doesNotMatch(page, /bootstrapRemoteHost|remote-host-add-ssh|sshIdentityFile|sshPassword/);

  assert.match(cssRule(".settings-remote-host-add-dialog"), /width:\s*min\(100%, 640px\)/);
  assert.match(cssRule(".settings-remote-host-card"), /background:\s*var\(--ds-tile\)/);
  assert.match(cssRule(".settings-remote-host-name"), /font-size:\s*var\(--text-md-plus\)/);
});

test("remote-host dialog form leaves space for focused input rings", () => {
  const formRule = cssRule(".settings-remote-host-add-dialog .settings-remote-host-form");
  assert.match(formRule, /overflow-x:\s*hidden/);
  assert.match(formRule, /padding:\s*2px(?:\s+2px){0,3}\s*;/);
});

test("remote host cards open project creation instead of a session workbench", () => {
  assert.match(page, /openProject\(\{ remoteHostKey: host\.hostKey \}\)/);
  assert.match(page, /remoteT\("newProject"\)/);
  assert.doesNotMatch(page, /RemoteHostSessions|selectedHost|remoteT\("sessions"\)/);
});

test("remote hosts omits instructional copy", () => {
  assert.doesNotMatch(page, /role="note"/);
  assert.doesNotMatch(page, /settings-row-desc/);
  assert.doesNotMatch(page, /hint=\{/);
  assert.doesNotMatch(page, /settings\.remoteHosts\.(overview|sshBody|pairBody|emptyBody)/);
  assert.doesNotMatch(page, /<SettingsCard title=\{t\("settings\.remoteHosts\.listTitle"\)\}/);
});

test("the remote-hosts destination is marked experimental", () => {
  assert.match(
    settingsNav,
    /\{\s*id: "remoteHosts",[\s\S]*?experimentalBadgeKey: "settings\.remoteHosts\.experimental",/,
  );
  assert.match(settings, /item\.experimentalBadgeKey \? \(/);
  assert.match(settings, /activeNavItem\?\.experimentalBadgeKey \? \(/);
  assert.match(settings, /className="settings-nav-experimental"/);
  assert.match(cssRule(".settings-nav-experimental"), /font-size:\s*var\(--text-2xs\)/);
  assert.doesNotMatch(page, /EXPERIMENTAL_FEATURES/);
  assert.doesNotMatch(page, /experimentalLan/);
  assert.doesNotMatch(page, /experimentalGateway/);
  assert.doesNotMatch(page, /SettingsCard/);
});

test("remote host inventory renders non-binary connection states with localized labels", () => {
  assert.match(page, /statusConnecting/);
  assert.match(page, /statusReconnecting/);
  assert.match(page, /statusActionRequired/);
  assert.match(page, /statusOffline/);
  assert.match(page, /legacySshNotice/);
});
