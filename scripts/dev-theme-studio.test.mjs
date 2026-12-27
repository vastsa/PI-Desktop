import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";

import {
  syncThemeStudioSnapshot,
  themeStudioEnv,
  themeStudioPaths,
} from "./dev-theme-studio.mjs";

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function createPluginSource(root) {
  const source = join(root, "plugin");
  write(join(source, "manifest.json"), '{"id":"pi.theme.studio"}\n');
  write(join(source, "main.js"), "export {};\n");
  write(join(source, "lib", "v2", "studio.mjs"), "export const revision = 1;\n");
  write(join(source, "lib", "obsolete.mjs"), "export const obsolete = true;\n");
  write(join(source, "assets", "icon-old.txt"), "old icon\n");
  write(join(source, "themes", "old.json"), '{"name":"old"}\n');
  write(join(source, "renderer", "index.html"), "<html></html>\n");
  return source;
}

test("theme studio paths place every child directory under the isolated runtime", () => {
  const paths = themeStudioPaths(join(tmpdir(), "theme-studio-root"));
  for (const dir of [
    paths.home,
    paths.data,
    paths.workspace,
    paths.profile,
    paths.appData,
    paths.localAppData,
    paths.codingAgent,
    paths.agents,
  ]) {
    assert.equal(dir.startsWith(paths.runtime + sep), true, `${dir} must be under ${paths.runtime}`);
  }
  assert.equal(paths.snapshot, join(paths.runtime, "pi.theme.studio"));
});

test("theme studio child environment isolates APPDATA, LOCALAPPDATA and agents to the test profile", () => {
  const paths = themeStudioPaths(join(tmpdir(), "theme-studio-root"));
  const hostBinary = join(paths.runtime, "pi-desktop-host-core");
  const baseEnv = {
    PATH: "/usr/bin",
    APPDATA: "/users/real/AppData/Roaming",
    LOCALAPPDATA: "/users/real/AppData/Local",
    PI_DESKTOP_AGENTS_DIR: "/users/real/.agents",
    PI_CODING_AGENT_DIR: "/users/real/.pi/agent",
    ELECTRON_RUN_AS_NODE: "1",
  };

  const env = themeStudioEnv(paths, hostBinary, baseEnv);

  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, paths.home);
  assert.equal(env.USERPROFILE, paths.home);
  assert.equal(env.APPDATA, join(paths.home, "AppData", "Roaming"));
  assert.equal(env.LOCALAPPDATA, join(paths.home, "AppData", "Local"));
  assert.equal(env.PI_DESKTOP_AGENTS_DIR, join(paths.home, ".agents"));
  assert.equal(env.PI_CODING_AGENT_DIR, join(paths.home, ".pi", "agent"));
  assert.equal(env.PI_DESKTOP_DATA_DIR, paths.data);
  assert.equal(env.PI_DESKTOP_HOST_BIN, hostBinary);
  assert.equal(env.ELECTRON_RENDERER_URL, "");
  assert.equal("ELECTRON_RUN_AS_NODE" in env, false);
  for (const key of ["APPDATA", "LOCALAPPDATA", "PI_DESKTOP_AGENTS_DIR"]) {
    assert.equal(env[key].startsWith(paths.runtime + sep), true, `${key} must stay under the test profile`);
  }
});

test("snapshot sync removes stale files and directories after source delete or rename", () => {
  const root = mkdtempSync(join(tmpdir(), "theme-studio-sync-"));
  try {
    const source = createPluginSource(root);
    const snapshot = join(root, "runtime", "pi.theme.studio");
    write(join(snapshot, "stale-before-sync.txt"), "stale\n");

    syncThemeStudioSnapshot(source, snapshot);

    assert.equal(existsSync(join(snapshot, "stale-before-sync.txt")), false);
    assert.equal(existsSync(join(snapshot, "lib", "v2", "studio.mjs")), true);
    assert.equal(existsSync(join(snapshot, "themes", "old.json")), true);
    assert.equal(existsSync(join(snapshot, "assets", "icon-old.txt")), true);

    rmSync(join(source, "lib", "obsolete.mjs"));
    renameSync(join(source, "lib", "v2"), join(source, "lib", "v3"));
    renameSync(join(source, "themes", "old.json"), join(source, "themes", "new.json"));
    renameSync(join(source, "assets", "icon-old.txt"), join(source, "assets", "icon-new.txt"));
    write(join(source, "lib", "v3", "studio.mjs"), "export const revision = 2;\n");

    syncThemeStudioSnapshot(source, snapshot);

    assert.equal(existsSync(join(snapshot, "lib", "obsolete.mjs")), false);
    assert.equal(existsSync(join(snapshot, "lib", "v2")), false);
    assert.equal(existsSync(join(snapshot, "lib", "v3", "studio.mjs")), true);
    assert.equal(readFileSync(join(snapshot, "lib", "v3", "studio.mjs"), "utf8"), "export const revision = 2;\n");
    assert.equal(existsSync(join(snapshot, "themes", "old.json")), false);
    assert.equal(existsSync(join(snapshot, "themes", "new.json")), true);
    assert.equal(existsSync(join(snapshot, "assets", "icon-old.txt")), false);
    assert.equal(existsSync(join(snapshot, "assets", "icon-new.txt")), true);

    assert.equal(existsSync(join(source, "lib", "obsolete.mjs")), false);
    assert.equal(existsSync(join(source, "lib", "v2")), false);
    assert.equal(existsSync(join(source, "lib", "v3", "studio.mjs")), true);
    assert.equal(existsSync(join(source, "themes", "new.json")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot sync refuses overlapping source and snapshot paths without deleting source", () => {
  const root = mkdtempSync(join(tmpdir(), "theme-studio-overlap-"));
  try {
    const source = createPluginSource(root);

    assert.throws(() => syncThemeStudioSnapshot(source, source), /overlapping its plugin source/);
    assert.equal(existsSync(join(source, "manifest.json")), true);
    assert.equal(existsSync(join(source, "main.js")), true);

    assert.throws(() => syncThemeStudioSnapshot(source, join(source, "snapshot")), /overlapping its plugin source/);
    assert.equal(existsSync(join(source, "main.js")), true);

    assert.throws(() => syncThemeStudioSnapshot(source, root), /overlapping its plugin source/);
    assert.equal(existsSync(join(source, "manifest.json")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
