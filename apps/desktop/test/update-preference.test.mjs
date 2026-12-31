import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const [
  policy,
  reminders,
  settingsPreference,
  updateSettingsSource,
  updateBannerSource,
  programDialogSource,
] = await Promise.all([
  import("../electron/main/update-policy.ts"),
  import("../electron/main/manual-update-reminder.ts"),
  import("../src/features/settings/update-preference.ts"),
  readFile(new URL("../src/features/settings/agent-sections.tsx", import.meta.url), "utf8"),
  readFile(new URL("../src/components/UpdateBanner.tsx", import.meta.url), "utf8"),
  readFile(
    new URL("../src/features/settings/PreviewProgramDialog.tsx", import.meta.url),
    "utf8",
  ),
]);

const {
  resolveDefaultUpdatePreference,
  resolveEffectiveUpdatePreference,
  resolveStoredUpdateChannel,
  resolveStoredUpdatePreference,
  resolveUpdateChannelPolicy,
  resolveUpdateMode,
} = policy;
const { ManualUpdateReminderTracker } = reminders;
const { isUpdateChannel, persistUpdateChannel, persistUpdatePreference } =
  settingsPreference;

 test("installed builds keep automatic by default while portable and ZIP builds default to manual", () => {
  assert.equal(resolveDefaultUpdatePreference("win32", true, {}, "installed"), "automatic");
  assert.equal(resolveDefaultUpdatePreference("win32", true, {}, "zip"), "manual");
  assert.equal(resolveDefaultUpdatePreference("win32", true, {}, "portable"), "manual");
  assert.equal(
    resolveDefaultUpdatePreference("win32", true, { PORTABLE_EXECUTABLE_FILE: "PI-Desktop.exe" }),
    "manual",
  );
  assert.equal(resolveDefaultUpdatePreference("darwin", true), "automatic");
  assert.equal(resolveDefaultUpdatePreference("linux", true, { APPIMAGE: "/tmp/app.AppImage" }), "automatic");
  assert.equal(resolveDefaultUpdatePreference("linux", true, {}), "manual");
});

test("unset preferences use package defaults and unsupported automatic preferences fail safe", () => {
  assert.equal(resolveStoredUpdatePreference(undefined, "automatic"), "automatic");
  assert.equal(resolveStoredUpdatePreference("manual", "automatic"), "manual");
  assert.equal(resolveStoredUpdatePreference("invalid", "manual"), "manual");
  assert.equal(resolveEffectiveUpdatePreference("automatic", false), "manual");
  assert.equal(resolveEffectiveUpdatePreference("automatic", true), "automatic");
});

test("manual preference disables in-app delivery and explicit automatic restores supported delivery", () => {
  assert.equal(resolveUpdateMode("win32", true, {}, "installed", "manual"), "manual");
  assert.equal(resolveUpdateMode("win32", true, {}, "zip"), "manual");
  assert.equal(resolveUpdateMode("win32", true, {}, "portable"), "manual");
  assert.equal(resolveUpdateMode("win32", true, {}, "installed", "automatic"), "in-app");
  assert.equal(resolveUpdateMode("win32", true, {}, "zip", "automatic"), "manual");
  assert.equal(resolveUpdateMode("win32", true, {}, "portable", "automatic"), "manual");
  assert.equal(resolveUpdateMode("win32", true,
    { PORTABLE_EXECUTABLE_FILE: "PI-Desktop.exe" }, "installed", "automatic"), "manual");
  assert.equal(resolveUpdateMode("darwin", true, {}, undefined, "automatic"), "in-app");
  assert.equal(resolveUpdateMode("linux", true, {}, undefined, "automatic"), "manual");
  assert.equal(resolveUpdateMode("win32", false, {}, undefined, "automatic"), "disabled");
});

test("manual update reminder is persisted once per version and stays visible only in the current run", () => {
  const firstRun = new ManualUpdateReminderTracker();
  assert.deepEqual(firstRun.observe("0.15.9"), { show: true, persist: true });
  assert.deepEqual(firstRun.observe("0.15.9"), { show: true, persist: false });

  const afterRestart = new ManualUpdateReminderTracker("0.15.9");
  assert.deepEqual(afterRestart.observe("0.15.9"), { show: false, persist: false });
  assert.deepEqual(afterRestart.observe("0.15.10"), { show: true, persist: true });
});

test("Settings → Info saves only valid automatic/manual preferences", async () => {
  const writes = [];
  const saveSettings = async (patch) => writes.push(patch);
  assert.equal(await persistUpdatePreference("manual", saveSettings), true);
  assert.equal(await persistUpdatePreference("automatic", saveSettings), true);
  assert.equal(await persistUpdatePreference("disabled", saveSettings), false);
  assert.deepEqual(writes, [
    { updatePreference: "manual" },
    { updatePreference: "automatic" },
  ]);
  assert.match(updateSettingsSource, /<SettingsMenuSelect/);
  assert.match(updateSettingsSource, /persistUpdatePreference\(value, saveSettings\)/);
  assert.match(updateBannerSource, /manualReminder === true/);
});

test("dismissed update banner hides via persisted state, not component memory", () => {
  // The banner must consult the durable `dismissed` flag from UpdateState and
  // record the dismissal through the updatesDismiss IPC channel (#1317).
  assert.match(updateBannerSource, /update\.dismissed === true/);
  assert.match(updateBannerSource, /api\.updatesDismiss\(\)/);
});

test("the update channel selects the GitHub provider configuration", () => {
  // Stable keeps the historical latest-release discovery; beta additionally
  // reads the prerelease atom feed, which needs an explicit channel name
  // (#2846).
  assert.deepEqual(resolveUpdateChannelPolicy("stable"), {
    allowPrerelease: false,
    channel: "latest",
  });
  assert.deepEqual(resolveUpdateChannelPolicy("beta"), {
    allowPrerelease: true,
    channel: "beta",
  });
});

test("an unset or unknown stored channel follows stable", () => {
  assert.equal(resolveStoredUpdateChannel(undefined), "stable");
  assert.equal(resolveStoredUpdateChannel(null), "stable");
  assert.equal(resolveStoredUpdateChannel("stable"), "stable");
  assert.equal(resolveStoredUpdateChannel("beta"), "beta");
  assert.equal(resolveStoredUpdateChannel("nightly"), "stable");
});

test("Settings → Info saves only valid stable/beta channels", async () => {
  assert.equal(isUpdateChannel("stable"), true);
  assert.equal(isUpdateChannel("beta"), true);
  assert.equal(isUpdateChannel("nightly"), false);
  assert.equal(isUpdateChannel(undefined), false);
  const writes = [];
  const saveSettings = async (patch) => writes.push(patch);
  assert.equal(await persistUpdateChannel("beta", saveSettings), true);
  assert.equal(await persistUpdateChannel("nightly", saveSettings), false);
  assert.deepEqual(writes, [{ updateChannel: "beta" }]);
});

test("Settings → Info joins and leaves the preview program behind a consent dialog", () => {
  // The row is a program, not a channel selector: joining and leaving each open
  // the dialog that spells out the consequence (#2846).
  assert.match(updateSettingsSource, /t\("updates\.programTitle"\)/);
  assert.match(updateSettingsSource, /t\("updates\.programJoinedBadge"\)/);
  assert.match(
    updateSettingsSource,
    /openProgramDialog\(joinedProgram \? "leave" : "join"\)/,
  );
  assert.match(updateSettingsSource, /persistUpdateChannel\(target, saveSettings\)/);
  assert.match(
    updateSettingsSource,
    /settings\?\.updateChannel \?\? update\?\.channel \?\? "stable"/,
  );
  assert.match(updateSettingsSource, /<PreviewProgramDialog/);
  assert.doesNotMatch(updateSettingsSource, /updates\.channelTitle/);
});

test("the consent dialog states the shared-data and no-rollback risk", () => {
  assert.match(programDialogSource, /updates\.programJoinRisk/);
  assert.match(programDialogSource, /updates\.programJoinQuestion/);
  assert.match(programDialogSource, /updates\.programJoinConfirm/);
  assert.match(programDialogSource, /updates\.programLeaveBody/);
  assert.match(programDialogSource, /updates\.programLeaveConfirm/);
  assert.match(programDialogSource, /role="dialog"/);
  assert.match(programDialogSource, /aria-modal="true"/);
});
