#!/usr/bin/env node
// Run with Node, not a user's Electron profile. No Host, model or network.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { macosWindowSurfaceOptions } from "../apps/desktop/electron/main/window-background.ts";
import { loadStyles } from "../apps/desktop/test/helpers/styles.mjs";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";

const root = repositoryRoot();
if (process.argv[2] && (process.platform !== "darwin" || process.arch !== "arm64")) {
  throw new Error("Device GPU sampling requires an Apple Silicon Mac");
}
const { appDir, electronBinary } = resolveElectronBinary(root);
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-motion-"));
try {
  const src = join(appDir, "src");
  const css = (await loadStyles()).replace('@import "tailwindcss";', "") +
    await readFile(join(src, "styles/subagent-avatar.css"), "utf8");
  await writeFile(join(dir, "styles.css"), css);
  await writeFile(join(dir, "index.html"), `<!doctype html>
    <html data-theme="dark" data-platform="${process.platform}"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'">
    <title>PI Desktop · Motion benchmark</title><link rel="stylesheet" href="styles.css">
    <div id="root"></div><script src="fixture.js"></script></html>`);
  await build({
    stdin: {
      contents: await readFile(join(root, "scripts/e2e/desktop-motion.jsx"), "utf8"),
      loader: "jsx", resolveDir: src,
    },
    outfile: join(dir, "fixture.js"), bundle: true, jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const fingerprint = createHash("sha256").update(css)
    .update(await readFile(join(dir, "fixture.js")))
    .update(await readFile(join(appDir, "electron/main/window-background.ts")))
    .digest("hex");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const config = {
    glass: macosWindowSurfaceOptions(true, "#181818"),
    opaque: macosWindowSurfaceOptions(false, "#181818"),
    revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    fingerprint,
    output: process.argv[2] ? resolve(process.argv[2]) : null,
  };
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
  execFileSync(electronBinary, [
    `--user-data-dir=${join(dir, "profile")}`, join(root, "scripts/e2e/desktop-motion.cjs"), dir,
  ], { env, stdio: "inherit", timeout: 180_000 });
} finally {
  await rm(dir, { recursive: true, force: true });
}
