import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { verifyPluginPrivateData, writeFixturePlugin } from "./kylin-upgrade-plugin.mjs";

test("relaunch detects lost or changed plugin private settings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pie-upgrade-plugin-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = "expected-private-data";
  const plugin = join(root, "plugin");
  const settings = join(root, "settings.json");
  await writeFixturePlugin(plugin, "e2e.test-plugin", "Upgrade test plugin");
  const manifest = JSON.parse(await readFile(join(plugin, "manifest.json"), "utf8"));
  const source = await readFile(join(plugin, manifest.main), "utf8");
  const setSettings = (value) => writeFile(settings, JSON.stringify(value));
  const getSettings = async () => {
    try {
      return JSON.parse(await readFile(settings, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return {};
    }
  };
  const relaunch = async () => {
    const module = { exports: {} };
    runInNewContext(source, { module, pi: { plugin: { getSettings, setSettings } } });
    await module.exports.onLoad?.();
  };

  await setSettings({ baselineMarker: marker });
  await relaunch();
  assert.equal((await verifyPluginPrivateData(settings, marker)).value.baselineMarker, marker);

  await rm(settings);
  await relaunch();
  await assert.rejects(verifyPluginPrivateData(settings, marker), /Missing plugin private settings/);

  await setSettings({ baselineMarker: "changed-private-data" });
  await relaunch();
  await assert.rejects(verifyPluginPrivateData(settings, marker), /Unexpected plugin private settings/);
});
