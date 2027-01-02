import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const verify = require("../build/verify-windows-distribution.cjs");
const builder = createRequire(require.resolve("electron-builder/package.json"));
const asar = createRequire(builder.resolve("app-builder-lib/package.json"))("@electron/asar");
const { resolveFunction } = builder("app-builder-lib/out/util/resolve.js");

test("every Windows build runs the packaged distribution check", async () => {
  const { build } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const desktopDir = join(import.meta.dirname, "..");
  const originalCwd = process.cwd();
  try {
    // electron-builder resolves relative hooks from the package cwd. Its
    // workspace discovery can fall back to the desktop project directory.
    process.chdir(desktopDir);
    for (const root of [desktopDir, join(desktopDir, "../..")]) {
      assert.equal(await resolveFunction("module", build.afterPack, "afterPack", root), verify);
    }
  } finally {
    process.chdir(originalCwd);
  }
});

test("a Windows package with another target's update marker fails the build", async (t) => {
  const appOutDir = await mkdtemp(join(tmpdir(), "pi-distribution-"));
  t.after(() => rm(appOutDir, { recursive: true, force: true }));
  const source = join(appOutDir, "app");
  await mkdir(source);
  await mkdir(join(appOutDir, "resources"));
  // Every pass overwrites the same unpacked directory, as release builds do.
  const pack = async (piDistribution, ...names) => {
    await writeFile(join(source, "package.json"), JSON.stringify({ piDistribution }));
    await asar.createPackage(source, join(appOutDir, "resources", "app.asar"));
    await verify({ appOutDir, electronPlatformName: "win32", targets: names.map((name) => ({ name })) });
  };

  await pack("installed", "nsis");
  await assert.rejects(pack("installed", "zip"), /zip package is marked piDistribution=installed, expected zip/);
  await pack("zip", "zip");
  await assert.rejects(pack("installed", "portable"), /expected portable/);
  await pack("portable", "portable");
  await assert.rejects(pack("zip", "nsis"), /expected installed/);
  await assert.rejects(pack(undefined, "zip"), /expected zip/);
  await assert.rejects(pack("installed", "nsis", "zip"), /expected zip/, "one pass cannot label two targets");
});

test("unpacked and non-Windows builds need no distribution marker", async () => {
  await verify({ appOutDir: "missing", electronPlatformName: "win32", targets: [] });
  await verify({ appOutDir: "missing", electronPlatformName: "darwin", targets: [{ name: "zip" }] });
});
