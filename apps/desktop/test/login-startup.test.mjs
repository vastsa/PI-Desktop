import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLoginMode, installedDistribution, setLoginMode, startHidden } from "../electron/main/login-startup.ts";

test("only installed builds own the Windows login entry", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-login-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = { getAppPath: () => dir };
  assert.equal(installedDistribution(app), false);
  for (const piDistribution of [undefined, "zip", "portable", "installed"]) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ piDistribution }));
    assert.equal(installedDistribution(app), piDistribution === "installed");
  }
});

test("login is opt-in and only the packaged executable and fixed arguments are registered", () => {
  let items = [];
  const adapter = {
    getLoginItemSettings: () => ({ launchItems: items }),
    setLoginItemSettings: ({ name, path, args, openAtLogin }) => {
      assert.equal(path, process.execPath);
      assert.equal(name, "net.aiuo.pi-desktop");
      items = openAtLogin ? [{ name, path, args, enabled: true, scope: "user" }] : [];
    },
  };
  assert.equal(getLoginMode(adapter), "off");
  assert.throws(() => setLoginMode(adapter, "--other"));
  assert.equal(setLoginMode(adapter, "tray"), "tray");
  assert.deepEqual(items[0].args, ["--pi-login-tray"]);
  items[0].enabled = false;
  assert.equal(getLoginMode(adapter), "off");
  assert.equal(setLoginMode(adapter, "window"), "window");
  assert.deepEqual(items[0].args, []);
  assert.equal(setLoginMode(adapter, "off"), "off");
  assert.equal(items.length, 0);
  assert.throws(() => setLoginMode({ ...adapter, setLoginItemSettings() {} }, "tray"));
});

test("manual start stays visible and a missing tray never strands the main window", () => {
  assert.equal(startHidden("win32", ["--pi-login-tray"], true), true);
  assert.equal(startHidden("win32", [], true), false);
  assert.equal(startHidden("win32", ["--pi-login-tray"], false), false);
  assert.equal(startHidden("linux", ["--pi-login-tray"], true), false);
});
