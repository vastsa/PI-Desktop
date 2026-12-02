import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { waitFor } from "./e2e/wait.mjs";

assert.equal(process.platform, "linux", "This packaged updater fixture exercises the Linux AppImage lane");
const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const scratch = await mkdtemp(join(tmpdir(), "pi-updater-e2e-"));
const packageDir = join(scratch, "package");
const appDir = join(packageDir, "resources/app");
const appImage = join(scratch, "fixture.AppImage");
const marker = join(scratch, "installed");
const original = "#!/bin/sh\nexit 99\n";
const artifact = Buffer.from(
  '#!/bin/sh\nprintf "%s\\n" "$APPIMAGE_SILENT_INSTALL" > "$PI_UPDATE_FIXTURE_MARKER"\n' +
  "# fixture payload\n".repeat(32_768),
);
const digest = createHash("sha512").update(artifact).digest("base64");
let completeDownloads = false;
let requests = 0;
let active = 0;
const server = createServer((request, response) => {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  if (path === "/latest-linux.yml") {
    response.end(JSON.stringify({
      version: "0.16.1",
      releaseDate: "2026-12-02T00:00:00.000Z",
      files: [{ url: "fixture.AppImage", sha512: digest, size: artifact.length }],
      path: "fixture.AppImage",
      sha512: digest,
    }));
  } else if (path === "/fixture.AppImage") {
    response.writeHead(302, { Location: "/payload.AppImage" }).end();
  } else if (path === "/payload.AppImage") {
    requests += 1;
    active += 1;
    response.on("close", () => { active -= 1; });
    response.writeHead(200, { "Content-Length": artifact.length });
    if (completeDownloads) response.end(artifact);
    else response.write(artifact.subarray(0, 1024));
  } else if (path === "/stats") {
    response.end(JSON.stringify({ requests, active }));
  } else {
    response.writeHead(404).end();
  }
});

async function launch(phase) {
  const env = {
    ...process.env,
    APPIMAGE: appImage,
    XDG_CACHE_HOME: join(scratch, "cache"),
    XDG_CONFIG_HOME: join(scratch, "config"),
    PI_UPDATE_FIXTURE_ROOT: scratch,
    PI_UPDATE_FIXTURE_PHASE: phase,
    PI_UPDATE_FIXTURE_MARKER: marker,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(join(packageDir, "pi-updater-fixture"), [], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => { output += chunk; });
  }
  const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000);
  try {
    const [code, signal] = await once(child, "close");
    assert.equal(code, 0, `${phase}: ${signal ?? ""}\n${output}`);
    assert.match(output, new RegExp(`UPDATER_E2E ${phase} passed`), output);
    console.log(`UPDATER_E2E ${phase} passed`);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "close");
    }
  }
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const feed = `http://127.0.0.1:${server.address().port}/`;
  await mkdir(appDir, { recursive: true });
  const electronDir = dirname(resolveElectronBinary(root).electronBinary);
  for (const name of await readdir(electronDir)) {
    if (name === "resources") continue;
    if (name === "electron") {
      await copyFile(join(electronDir, name), join(packageDir, "pi-updater-fixture"), constants.COPYFILE_FICLONE);
    } else {
      const source = name === "chrome-sandbox" && process.env.CHROME_DEVEL_SANDBOX
        ? process.env.CHROME_DEVEL_SANDBOX
        : join(electronDir, name);
      await symlink(source, join(packageDir, name));
    }
  }
  await writeFile(join(appDir, "package.json"), JSON.stringify({
    name: "pi-updater-e2e",
    version: "0.16.0",
    main: "main.cjs",
  }));
  await writeFile(join(packageDir, "resources/app-update.yml"), JSON.stringify({
    provider: "generic", url: feed, updaterCacheDirName: "pi-updater-e2e",
  }));
  await writeFile(appImage, original, { mode: 0o755 });
  await writeFile(join(scratch, "feed"), feed);
  const common = {
    bundle: true,
    nodePaths: [join(root, "apps/desktop/node_modules")],
    logLevel: "warning",
  };
  await build({
    ...common,
    entryPoints: [join(root, "scripts/e2e/updater-main.mjs")],
    outfile: join(appDir, "main.cjs"),
    platform: "node",
    format: "cjs",
    external: ["electron"],
  });
  await cp(join(root, "apps/desktop/out/preload/index.cjs"), join(appDir, "preload.cjs"));
  await build({
    ...common,
    entryPoints: [join(root, "scripts/e2e/updater-renderer.jsx")],
    outfile: join(appDir, "renderer.js"),
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
    alias: {
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
      i18next: join(root, "apps/desktop/node_modules/i18next"),
      "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
    },
    plugins: [{
      name: "local-url-assets",
      setup(builder) {
        builder.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({
          path: join(resolveDir, path.slice(0, -4)), namespace: "local-url-asset",
        }));
        builder.onLoad({ filter: /.*/, namespace: "local-url-asset" }, async ({ path }) => ({
          contents: await readFile(path), loader: "file",
        }));
      },
    }],
  });
  const renderer = join(root, "apps/desktop/out/renderer");
  const html = await readFile(join(renderer, "index.html"), "utf8");
  const styles = [...html.matchAll(/href="([^" ]+\.css)"/g)].map((match) => match[1]);
  assert(styles.length, "Build the desktop before running this fixture");
  await cp(join(renderer, "assets"), join(appDir, "assets"), { recursive: true });
  await writeFile(join(appDir, "index.html"), `<!doctype html><html data-platform="linux"><head>
    <meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:">
    ${styles.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}
    </head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>`);
  await launch("cancel");
  assert.equal(await readFile(appImage, "utf8"), original, "Manual quit must not install");
  await assert.rejects(stat(marker), { code: "ENOENT" });
  assert.equal(active, 0, "Cancellation must close the real HTTP transfer");
  assert.equal(requests, 1);
  completeDownloads = true;
  await launch("install");
  await waitFor(
    () => readFile(marker, "utf8").then(
      (value) => value === "true\n",
      (error) => { if (error.code === "ENOENT") return false; throw error; },
    ),
    5_000,
    "the real AppImage installer to launch the fixture",
  );
  assert.deepEqual(await readFile(appImage), artifact);
  assert.equal((await stat(appImage)).mode & 0o111, 0o111);
  assert.equal(requests, 2, "Retrying a completed download should reuse the verified cache");
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(scratch, { recursive: true, force: true });
}
