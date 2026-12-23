import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { minimalChildEnv, pluginChildEnv } from "../electron/main/child-process-env.ts";
import { mcpProcessEnv } from "../electron/main/plugin-mcp.ts";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");

/** Run `fn` with `patch` applied to `process.env`, restoring the host's values after. */
function withHostEnv(patch, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(patch)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("a plugin process carries the identity a spawned binary resolves ~ with", () => {
  withHostEnv({ HOME: "/tmp/pi-home", USER: "pi-user", USERPROFILE: "/tmp/pi-home" }, () => {
    const env = pluginChildEnv("com.example.plugin");
    assert.equal(env.HOME, "/tmp/pi-home");
    assert.equal(env.USER, "pi-user");
    assert.equal(env.USERPROFILE, "/tmp/pi-home");
    assert.equal(env.PI_PLUGIN_ID, "com.example.plugin");
    // PATH still crosses, or a bare command name could never be found.
    assert.ok(typeof env.PATH === "string" && env.PATH.length > 0);
  });
});

test("a variable the host does not have stays absent instead of empty", () => {
  withHostEnv({ HOME: undefined, USER: undefined, USERPROFILE: undefined }, () => {
    const env = pluginChildEnv("com.example.plugin");
    // `HOME=""` is worse than no HOME: a binary that would fall back to getpwuid
    // resolves `~` against the working directory instead.
    assert.equal("HOME" in env, false);
    assert.equal("USER" in env, false);
    assert.equal("USERPROFILE" in env, false);
  });
  withHostEnv({ HOME: "" }, () => {
    assert.equal("HOME" in minimalChildEnv(), false);
  });
});

test("the child environment stays closed to host secrets", () => {
  withHostEnv({ PI_TEST_SECRET: "must-not-cross", OPENAI_API_KEY: "sk-must-not-cross" }, () => {
    const envs = [
      pluginChildEnv("com.example.plugin"),
      mcpProcessEnv("com.example.plugin", {}),
    ];
    for (const env of envs) {
      assert.equal(env.PI_TEST_SECRET, undefined);
      assert.equal(env.OPENAI_API_KEY, undefined);
    }
  });
});

test("only the packaged File Manager can use the host's SSH agent", (t) => {
  const root = mkdtempSync(join(tmpdir(), "file-manager-agent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resources = join(root, "resources");
  const bundled = join(resources, "plugins", "pi.file-manager");
  const replacement = join(root, "installed", "pi.file-manager");
  mkdirSync(bundled, { recursive: true });
  mkdirSync(replacement, { recursive: true });

  const socket = join(root, "agent.sock");
  withHostEnv({ SSH_AUTH_SOCK: undefined }, () => {
    assert.equal(pluginChildEnv("pi.file-manager", bundled, resources).SSH_AUTH_SOCK, undefined);
  });
  withHostEnv({ SSH_AUTH_SOCK: socket }, () => {
    assert.equal(pluginChildEnv("pi.file-manager", bundled, resources).SSH_AUTH_SOCK, socket);
    assert.equal(pluginChildEnv("pi.file-manager", replacement, resources).SSH_AUTH_SOCK, undefined);
    assert.equal(pluginChildEnv("other.plugin", bundled, resources).SSH_AUTH_SOCK, undefined);
    assert.equal(pluginChildEnv("pi.file-manager", bundled).SSH_AUTH_SOCK, undefined);
    assert.equal(minimalChildEnv().SSH_AUTH_SOCK, undefined);
    assert.equal(mcpProcessEnv("pi.file-manager", {}).SSH_AUTH_SOCK, undefined);

    rmSync(bundled, { recursive: true });
    symlinkSync(replacement, bundled, "junction");
    assert.equal(pluginChildEnv("pi.file-manager", bundled, resources).SSH_AUTH_SOCK, undefined);
  });
});

test("a stdio MCP server gets the same identity, and declared values still win", () => {
  withHostEnv({ HOME: "/tmp/pi-home" }, () => {
    const env = mcpProcessEnv("com.example.plugin", { TOKEN: "t0ken" });
    assert.equal(env.HOME, "/tmp/pi-home");
    assert.equal(env.TOKEN, "t0ken");
    assert.equal(env.PI_PLUGIN_ID, "com.example.plugin");
  });
  // A plugin-declared value is the caller's explicit choice (D018), so it wins.
  withHostEnv({ HOME: "/tmp/pi-home" }, () => {
    assert.equal(mcpProcessEnv("com.example.plugin", { HOME: "/tmp/declared" }).HOME, "/tmp/declared");
  });
});

test("both plugin child environments are built from the one allowlist", () => {
  const runtimeSrc = readFileSync(join(desktopRoot, "electron/main/plugin-runtime.ts"), "utf8");
  const mcpSrc = readFileSync(join(desktopRoot, "electron/main/plugin-mcp.ts"), "utf8");
  const envSrc = readFileSync(join(desktopRoot, "electron/main/child-process-env.ts"), "utf8");
  assert.match(runtimeSrc, /const env = pluginChildEnv\(pluginId, pluginPath, app\.isPackaged \? process\.resourcesPath : undefined\)/);
  assert.match(runtimeSrc, /utilityProcess\.fork\(entry, \[\], \{[\s\S]*?\n    env,/);
  assert.match(mcpSrc, /minimalChildEnv\(\)/);
  assert.match(mcpSrc, /MCP_STDIO_HOST_ENV_KEYS/);
  // A second private allowlist is how the identity variables went missing once.
  // Windows extras (PATHEXT, FNM_DIR, …) live on the named list, not inline.
  assert.doesNotMatch(runtimeSrc, /pluginProcessEnv/);
  assert.doesNotMatch(mcpSrc, /for \(const key of \["SystemRoot"/);
  assert.doesNotMatch(runtimeSrc, /for \(const key of \["PATH"/);
  assert.match(envSrc, /"HOME",\s*\n\s*"USER",\s*\n\s*"USERPROFILE",/);
});
