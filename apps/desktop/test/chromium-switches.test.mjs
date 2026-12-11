import assert from "node:assert/strict";
import test from "node:test";
import { readMainModule } from "./helpers/source-contracts.mjs";
import {
  applyPlatformChromiumSwitches,
  MACOS_CHROMIUM_FEATURES,
  mergeChromiumFeatures,
} from "../electron/main/chromium-switches.ts";

test("mergeChromiumFeatures preserves existing flags and avoids duplicates", () => {
  assert.equal(
    mergeChromiumFeatures(undefined, MACOS_CHROMIUM_FEATURES),
    "CADisplayLinkInBrowser,CADisplayLinkInGpu",
  );
  assert.equal(
    mergeChromiumFeatures(" FooFeature , CADisplayLinkInGpu , ,BarFeature ", MACOS_CHROMIUM_FEATURES),
    "FooFeature,CADisplayLinkInGpu,BarFeature,CADisplayLinkInBrowser",
  );
});

test("applyPlatformChromiumSwitches enables CADisplayLink only on macOS", () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const calls = [];
    const values = new Map([["enable-features", "ExistingFeature"]]);
    applyPlatformChromiumSwitches(
      {
        appendSwitch: (flag, value) => calls.push([flag, value]),
        getSwitchValue: (flag) => values.get(flag) ?? "",
      },
      platform,
    );
    assert.deepEqual(calls[0], ["disable-renderer-accessibility", undefined]);
    if (platform === "darwin") {
      assert.deepEqual(calls, [
        ["disable-renderer-accessibility", undefined],
        ["enable-features", "ExistingFeature,CADisplayLinkInBrowser,CADisplayLinkInGpu"],
      ]);
    } else {
      assert.equal(calls.length, 1);
    }
  }
});

test("applyPlatformChromiumSwitches tolerates commandLine mocks without getSwitchValue", () => {
  const calls = [];
  applyPlatformChromiumSwitches({ appendSwitch: (flag, value) => calls.push([flag, value]) }, "darwin");
  assert.deepEqual(calls, [
    ["disable-renderer-accessibility", undefined],
    ["enable-features", "CADisplayLinkInBrowser,CADisplayLinkInGpu"],
  ]);
});

test("installation bootstrap applies platform Chromium switches before ready", async () => {
  const installation = await readMainModule("installation.ts");
  assert.match(installation, /applyPlatformChromiumSwitches\(app\.commandLine\)/);
  assert.doesNotMatch(installation, /app\.commandLine\.appendSwitch\(/);
});
