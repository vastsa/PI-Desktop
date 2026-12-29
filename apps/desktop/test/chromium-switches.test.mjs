import assert from "node:assert/strict";
import test from "node:test";
import { readMainModule } from "./helpers/source-contracts.mjs";
import { applyPlatformChromiumSwitches } from "../electron/main/chromium-switches.ts";

test("applyPlatformChromiumSwitches only disables renderer accessibility", () => {
  const calls = [];
  applyPlatformChromiumSwitches({ appendSwitch: (flag, value) => calls.push([flag, value]) });
  assert.deepEqual(calls, [["disable-renderer-accessibility", undefined]]);
});

test("macOS startup does not opt into CADisplayLink VSync (frozen window after lid reopen)", async () => {
  const [switches, installation] = await Promise.all([
    readMainModule("chromium-switches.ts"),
    readMainModule("installation.ts"),
  ]);
  for (const source of [switches, installation]) {
    assert.doesNotMatch(source, /["']CADisplayLinkIn(Browser|Gpu)["']/);
    assert.doesNotMatch(source, /["']enable-features["']/);
  }
});

test("installation bootstrap applies platform Chromium switches before ready", async () => {
  const installation = await readMainModule("installation.ts");
  assert.match(installation, /applyPlatformChromiumSwitches\(app\.commandLine\)/);
  assert.doesNotMatch(installation, /app\.commandLine\.appendSwitch\(/);
});
