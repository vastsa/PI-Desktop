const { createRequire } = require("node:module");
const path = require("node:path");

/** The updater marker each Windows target must carry (D603, ADR 0197). */
const DISTRIBUTIONS = { nsis: "installed", zip: "zip", portable: "portable" };

/**
 * electron-builder `afterPack` hook. A lost command-line option leaves the
 * default marker in place without any error, so read the packed archive and
 * fail the build before a mislabelled package can be uploaded.
 */
module.exports = async function verifyWindowsDistribution({ appOutDir, electronPlatformName, targets }) {
  if (electronPlatformName !== "win32") return;
  const expected = targets.filter(({ name }) => Object.hasOwn(DISTRIBUTIONS, name));
  // `electron-builder --dir` packs no distributable.
  if (expected.length === 0) return;

  // electron-builder owns the asar version that wrote the archive.
  const desktop = createRequire(path.join(__dirname, "../apps/desktop/package.json"));
  const builder = createRequire(desktop.resolve("electron-builder/package.json"));
  const asar = createRequire(builder.resolve("app-builder-lib/package.json"))("@electron/asar");
  const archive = path.join(appOutDir, "resources", "app.asar");
  // The three passes reuse one output path, and asar caches headers by path.
  asar.uncache(archive);
  const { piDistribution } = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));

  for (const { name } of expected) {
    if (piDistribution !== DISTRIBUTIONS[name]) {
      throw new Error(
        `Windows ${name} package is marked piDistribution=${piDistribution}, expected ${DISTRIBUTIONS[name]}. ` +
          "Build each target through scripts/build-desktop-release.mjs.",
      );
    }
  }
};
