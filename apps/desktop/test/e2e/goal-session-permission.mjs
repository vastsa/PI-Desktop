// Run against a built Desktop and Host. Only the user-facing menu sets Auto.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertDesktopBuild, repositoryRoot } from "../../../../scripts/e2e/boot.mjs";
import { Host, resolveHostBinary } from "../../../../scripts/e2e/host.mjs";
import { beginTurn, createSession, endTurn } from "../../../../scripts/e2e/session.mjs";
import { launchLiveVoiceDesktop } from "../../../../scripts/e2e/live-voice-desktop.mjs";
import { waitFor } from "../../../../scripts/e2e/wait.mjs";

const root = resolve(process.argv[2] || repositoryRoot());
assertDesktopBuild(root);
assert.ok(process.env.PI_SCRATCH_DIR && process.env.PI_DESKTOP_HOST_BIN);
const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "goal-permission-"));
const dataDir = join(dir, "data"), profile = join(dir, "profile"), home = join(dir, "home"), project = join(dir, "project");
const host = new Host(resolveHostBinary(), dataDir, { env: { HOME: home, USERPROFILE: home } });
let desktop;
try {
  for (const path of [dataDir, profile, home, project]) await mkdir(path);
  await host.start();
  await host.call("workspace.set", { path: project });
  await host.call("settings.set", { language: "en", defaultPermissionMode: "accept-edits" });
  const other = await createSession(host, project, "Unchanged session");
  const session = await createSession(host, project, "Permission selection");
  await host.stop();

  const launch = () => launchLiveVoiceDesktop({ root, dataDir, profile, home, evidence: dir, syntheticMicrophone: false });
  desktop = await launch();
  const row = `[data-sidebar-session-row="${session.id}"] .thread-item-main`;
  const click = async (selector, text) => {
    await waitFor(() => desktop.evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(el => !el.disabled &&
        (${text === undefined ? "true" : `el.textContent.trim() === ${JSON.stringify(text)}`}));
      if (!el) return false;
      el.click(); return true;
    })()`), 8000, `available ${selector} ${text ?? ""}`);
  };
  const chip = ".composer-permission button";
  const permission = () => desktop.evaluate(`document.querySelector('${chip}')?.textContent.trim()`);
  const sessions = async () => (await desktop.invoke("sessionList")).sessions;
  const current = async () => (await sessions()).find(({ id }) => id === session.id);
  await click(row);
  await click(".composer-mode-chip");
  await click('.composer-mode-menu [role="menuitemradio"]', "Goal");
  await waitFor(async () => (await current()).mode === "goal", 5000, "Goal selection persisted");
  assert.equal((await current()).permissionMode, "inherit");
  await waitFor(() => desktop.evaluate(`!!document.querySelector('.composer-mode-chip[data-mode="goal"]')`), 5000, "Goal rendered");
  const before = { label: await permission(), disabled: await desktop.evaluate(`document.querySelector('${chip}').disabled`) };
  console.log("Goal with inherited accept-edits:", before);
  assert.deepEqual(before, { label: "Accept edits", disabled: false });
  await click(chip);
  assert.equal(await desktop.evaluate(`document.querySelector('.composer-permission-menu [aria-checked="true"]').textContent.trim()`), "Accept edits");
  const option = '.composer-permission-menu [role="menuitemradio"]';
  await click(option, "Ask every time");
  await waitFor(async () => (await current()).permissionMode === "ask" && await permission() === "Ask every time", 5000, "explicit Ask");
  await click(chip);
  await click(option, "Auto");
  await waitFor(async () => (await current()).permissionMode === "auto" && await permission() === "Auto", 5000, "Auto selection persisted");
  assert.equal((await sessions()).find(({ id }) => id === other.id).permissionMode, "inherit");
  assert.equal((await desktop.invoke("settingsGet")).defaultPermissionMode, "accept-edits");
  await desktop.close();
  desktop = await launch();
  await click(row);
  await waitFor(async () => await permission() === "Auto", 5000, "Reloaded Goal permission");
  await click(chip);
  assert.equal(await desktop.evaluate(`document.querySelector('.composer-permission-menu [aria-checked="true"]').textContent.trim()`), "Auto");
  await desktop.close();
  desktop = null;

  // New Host process, same scratch database. Exercise policy, not just the saved string.
  await host.start();
  const evaluate = (sessionId, turnId) => host.call("permissions.evaluate", { sessionId, turnId, toolName: "Bash", args: { command: "echo check" } });
  assert.equal((await evaluate(other.id)).decision, null, "unrelated session still requires approval");
  await assert.rejects(evaluate(session.id), { errorCode: "MODE_CLAIM_MISMATCH" });
  const turnId = await beginTurn(host, session.id);
  const claim = await host.call("modes.start", { sessionId: session.id, turnId, input: "Verify permission" });
  assert.equal(claim.claimed, true);
  assert.equal((await evaluate(session.id, turnId)).decision, "allow-once", "explicit Auto on claimed work stage");
  await endTurn(host, turnId);
  console.log("PASS explicit Goal Auto, reload, session isolation and Host policy");
} finally {
  await desktop?.close();
  await host.stop();
  await rm(dir, { recursive: true, force: true }).catch(error => {
    // Windows can briefly retain the project directory after Electron exits.
    if (error.code !== "EBUSY") throw error;
    console.warn("Scratch directory pending cleanup:", dir);
  });
}
