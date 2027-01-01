/**
 * Settings ▸ Remote Hosts page contract.
 *
 * Guards the redesigned RACP-WS onboarding empty state, paired-host inventory,
 * code-first Pair/Edit dialogs, inline removal confirmation, and LAN WebUI
 * copy-pairing-code bridge.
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
const dialogs = readFileSync(
  new URL("../src/components/settings/RemoteHostDialogs.tsx", import.meta.url),
  "utf8",
);
const lanPair = readFileSync(
  new URL("../src/features/lan-webui/LanPairDialog.tsx", import.meta.url),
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

test("remote hosts renders onboarding empty state, host cards, and code-first Pair/Edit dialogs", () => {
  assert.doesNotMatch(page, /role="tablist"/);
  assert.ok(page.includes('id="remote-host-add-pair"'));
  assert.ok(page.includes('aria-haspopup="dialog"'));
  assert.match(page, /settings-remote-host-hero/);
  assert.match(page, /settings-remote-host-guides/);
  assert.match(page, /PI_HOST_COMMAND/);
  assert.match(page, /api\.pairRemoteHost\(/);
  assert.match(page, /api\.updateRemoteHost\(/);
  assert.match(page, /api\.listRemoteHosts\(/);
  assert.match(page, /api\.removeRemoteHost\(/);
  assert.match(page, /confirmRemove/);
  assert.doesNotMatch(page, /bootstrapRemoteHost|remote-host-add-ssh|sshIdentityFile|sshPassword/);

  assert.ok(dialogs.includes('id="remote-host-add-panel-pair"'));
  assert.ok(dialogs.includes('id="remote-host-edit-panel"'));
  assert.match(dialogs, /portalOverlay\(/);
  assert.match(dialogs, /parsePairingUri/);
  assert.match(dialogs, /className="dialog settings-remote-host-add-dialog"/);
  assert.match(dialogs, /aria-modal="true"/);
  assert.match(dialogs, /aria-labelledby="settings-remote-host-add-dialog-title"/);
  assert.match(dialogs, /event\.key === "Escape"/);

  assert.match(cssRule(".settings-remote-host-add-dialog"), /width:\s*min\(100%, 560px\)/);
  assert.match(cssRule(".settings-remote-host-card"), /background:\s*var\(--ds-tile\)/);
  assert.match(cssRule(".settings-remote-host-name"), /font-size:\s*var\(--text-md-plus\)/);
});

test("LAN pairing dialog exposes a copy button for the encrypted app/desktop pairing code", () => {
  assert.match(lanPair, /<CopyButton key=\{uri\} text=\{uri\} label=\{t\("copyCode"\)\} \/>/);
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
});

test("remote host inventory renders non-binary connection states with localized labels", () => {
  assert.match(page, /statusConnecting/);
  assert.match(page, /statusReconnecting/);
  assert.match(page, /statusActionRequired/);
  assert.match(page, /statusOffline/);
  assert.match(page, /legacySshNotice/);
});
