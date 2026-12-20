#!/usr/bin/env node
/**
 * Prepare an isolated Pie Code 0.24.0 upgrade sample on Kylin ARM64.
 *
 * The sample keeps user data outside the release checkout, captures a
 * recoverable backup, and writes the observed schema/plugin/runtime state to
 * manifest.json for later 0.25.0 upgrade verification.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  access, chmod, cp, lstat, mkdir, readFile, readdir, readlink, realpath,
  writeFile,
} from "node:fs/promises";
import { networkInterfaces, release } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

import { IPC } from "../packages/shared/dist/protocol.js";
import { Host } from "./e2e/host.mjs";

const VERSION = "0.24.0";
const BUILD_COMMIT = "509c369c9960174bded6107717ed0472ae6ecc1e";
const PUBLISHED_DEB_SHA256 =
  "7255b1fafd2800e05cf0d217907f56652fee3e28723a27e30e6e3121d7e08933";
const OFFICE_RUNTIME_ID = "pie.office-runtime";
const ENABLED_PLUGIN_ID = "e2e.upgrade-baseline-enabled";
const DISABLED_PLUGIN_ID = "e2e.upgrade-baseline-disabled";
const LOCAL_STORAGE_KEY = "pie-code-upgrade-baseline";
const PROJECT_FILE = "baseline-project.txt";

const [mode, stateArgument, debArgument, ...extra] = process.argv.slice(2);
if (mode === "--help" || mode === "-h") {
  console.log(
    "Usage: node scripts/e2e-kylin-upgrade-baseline.mjs <default|custom> <new-state-dir> <pie-code_0.24.0_arm64.deb>",
  );
  process.exit(0);
}
assert.ok(
  ["default", "custom"].includes(mode) && stateArgument && debArgument && extra.length === 0,
  "Usage: node scripts/e2e-kylin-upgrade-baseline.mjs <default|custom> <new-state-dir> <pie-code_0.24.0_arm64.deb>",
);
assert.equal(`${process.platform}/${process.arch}`, "linux/arm64");
assert.ok(
  Object.values(networkInterfaces()).flat().every((address) => address.internal),
  "Run in an isolated network namespace with only loopback enabled.",
);

const appBin = resolve(
  process.env.PI_CODE_E2E_APP_BIN ?? "/opt/Pie Code/pie-code",
);
const hostBin = resolve(
  process.env.PI_DESKTOP_HOST_BIN ??
    join(dirname(appBin), "resources/bin/pi-desktop-host-core"),
);
const deb = resolve(debArgument);
const stateRoot = resolve(stateArgument);
assert.ok(isAbsolute(stateRoot));
await assertNewPath(stateRoot, "sample state directory");

const debName = deb.split("/").at(-1);
assert.equal(debName, `pie-code_${VERSION}_arm64.deb`);
assert.equal(await sha256File(deb), PUBLISHED_DEB_SHA256);

const sampleRoot = join(stateRoot, "sample");
const home = join(sampleRoot, "home");
const project = join(sampleRoot, PROJECT_FILE.slice(0, -4));
const defaultData = join(home, ".pie-code");
const defaultBrowser = join(home, ".config", "Pie Code");
const customRoot = join(sampleRoot, "custom");
const dataRoot = mode === "default" ? defaultData : join(customRoot, "data");
const browserRoot =
  mode === "default" ? defaultBrowser : join(customRoot, "browser");
const pluginSourceRoot = join(sampleRoot, "plugin-sources");

await mkdir(stateRoot, { recursive: true, mode: 0o700 });
await Promise.all([
  mkdir(home, { recursive: true, mode: 0o700 }),
  mkdir(project, { recursive: true, mode: 0o700 }),
]);
await writeFile(join(project, PROJECT_FILE), "Retain this project through 0.25.0.\n");

let storagePointer;
if (mode === "custom") {
  await Promise.all([
    mkdir(dataRoot, { recursive: true, mode: 0o700 }),
    mkdir(browserRoot, { recursive: true, mode: 0o700 }),
  ]);
  storagePointer = join(defaultBrowser, "storage-location.json");
  await mkdir(dirname(storagePointer), { recursive: true, mode: 0o700 });
  await writeJson(storagePointer, {
    version: 1,
    roots: { data: dataRoot, browser: browserRoot },
    backups: [],
  });
}

const enabledMarker = `enabled-${mode}-baseline-marker`;
await writeFixturePlugin(
  join(pluginSourceRoot, ENABLED_PLUGIN_ID),
  ENABLED_PLUGIN_ID,
  "Upgrade baseline enabled",
  enabledMarker,
);
await writeFixturePlugin(
  join(pluginSourceRoot, DISABLED_PLUGIN_ID),
  DISABLED_PLUGIN_ID,
  "Upgrade baseline disabled",
  "disabled-plugin-must-not-load",
);

const createdAt = new Date().toISOString();
const skillId = "upgrade-baseline-skill";
const userMessage = `Retain this completed baseline request for ${mode}.`;
const assistantMessage = `Retain this completed baseline answer for ${mode}.`;
const localStorageValue = `${mode}-${VERSION}-local-storage`;
const baseEnv = {
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  PI_DESKTOP_AGENTS_DIR: join(home, ".agents"),
  LANG: process.env.LANG || "C.UTF-8",
};

const setupHost = new Host(hostBin, dataRoot, {
  env: baseEnv,
  quiet: true,
});
let sessionId;
let skillPath;
try {
  await setupHost.start();
  await setupHost.call("settings.set", {
    theme: "light",
    language: "en",
    defaultPermissionMode: "ask",
    closeBehavior: "quit",
  });
  await setupHost.call("workspace.set", { path: project });
  const { skill } = await setupHost.call("skills.create", {
    level: "global",
    shape: "directory",
    id: skillId,
    name: "Upgrade baseline skill",
    description: "Retain this user Skill through the Pie Code upgrade.",
    body: `# Upgrade baseline skill\n\nMarker for ${mode}.\n`,
    enabled: true,
  });
  skillPath = skill.path;
  const { session } = await setupHost.call("session.create", {
    title: "Retained completed baseline session",
    projectPath: project,
    mode: "agent",
    permissionMode: "ask",
  });
  sessionId = session.id;
  await setupHost.call("session.appendMessage", {
    sessionId,
    message: {
      id: "baseline-user-message",
      role: "user",
      content: userMessage,
      createdAt,
    },
  });
  await setupHost.call("session.appendMessage", {
    sessionId,
    message: {
      id: "baseline-assistant-message",
      role: "assistant",
      content: assistantMessage,
      status: "complete",
      createdAt,
    },
  });
  await setupHost.call("plugins.installFromPath", {
    path: join(pluginSourceRoot, ENABLED_PLUGIN_ID),
    enable: false,
  });
  await setupHost.call("plugins.installFromPath", {
    path: join(pluginSourceRoot, DISABLED_PLUGIN_ID),
    enable: false,
  });
} finally {
  await setupHost.stop().catch(() => {});
}

const appEnv = {
  PATH: process.env.PATH,
  HOME: home,
  DISPLAY: process.env.DISPLAY,
  XAUTHORITY: process.env.XAUTHORITY,
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  LANG: process.env.LANG || "C.UTF-8",
};
delete appEnv.XDG_CONFIG_HOME;

let app = await bootApp();
try {
  const version = await app.invoke(IPC.invoke.appGetVersion);
  assert.equal(version.version, VERSION);
  const storage = await app.invoke(IPC.invoke.storageGet);
  assert.equal(storage.dataPath, dataRoot);
  assert.equal(storage.browserPath, browserRoot);
  await app.invoke(IPC.invoke.settingsSet, {
    theme: "light",
    language: "en",
    defaultPermissionMode: "ask",
    closeBehavior: "quit",
  });
  const skills = await app.invoke(IPC.invoke.skillList, { level: "global" });
  assert.ok(
    skills.skills.some((skill) => skill.id === skillId && skill.path === skillPath),
    "The user Skill must be discoverable from the isolated default home.",
  );
  const session = (await app.invoke(IPC.invoke.sessionGet, { id: sessionId })).session;
  assert.ok(session.messages.some((message) => message.content === userMessage));
  assert.ok(
    session.messages.some(
      (message) =>
        message.content === assistantMessage && message.status === "complete",
    ),
  );
  await app.evaluate(
    `localStorage.setItem(${JSON.stringify(LOCAL_STORAGE_KEY)}, ${JSON.stringify(localStorageValue)})`,
  );

  let plugins = (await app.invoke(IPC.invoke.pluginList)).plugins;
  const office = plugins.find((plugin) => plugin.id === OFFICE_RUNTIME_ID);
  assert.equal(office?.bundled, true);
  assert.equal(office?.enabled, false);
  await app.invoke(IPC.invoke.pluginSetScope, {
    id: ENABLED_PLUGIN_ID,
    scope: { mode: "projects", projects: [project] },
  });
  await app.invoke(IPC.invoke.pluginEnable, ENABLED_PLUGIN_ID);
  await app.invoke(IPC.invoke.pluginSetScope, {
    id: OFFICE_RUNTIME_ID,
    scope: { mode: "projects", projects: [project] },
  });
  await app.invoke(IPC.invoke.pluginEnable, OFFICE_RUNTIME_ID);
  plugins = (await app.invoke(IPC.invoke.pluginList)).plugins;
  assertPluginState(plugins, ENABLED_PLUGIN_ID, true, project);
  assertPluginState(plugins, DISABLED_PLUGIN_ID, false);
  assertPluginState(plugins, OFFICE_RUNTIME_ID, true, project);
  assert.equal(
    plugins.find((plugin) => plugin.id === OFFICE_RUNTIME_ID)?.bundled,
    true,
  );
} finally {
  await app.stop();
}

const privateData = await waitForPluginSettings(
  join(dataRoot, "plugins", "data", ENABLED_PLUGIN_ID, "settings.json"),
  enabledMarker,
);

app = await bootApp();
let verifiedPlugins;
let verifiedStorage;
let verifiedSettings;
try {
  assert.equal((await app.invoke(IPC.invoke.appGetVersion)).version, VERSION);
  verifiedStorage = await app.invoke(IPC.invoke.storageGet);
  assert.equal(verifiedStorage.dataPath, dataRoot);
  assert.equal(verifiedStorage.browserPath, browserRoot);
  verifiedSettings = await app.invoke(IPC.invoke.settingsGet);
  assert.equal(verifiedSettings.theme, "light");
  assert.equal(verifiedSettings.language, "en");
  assert.equal(verifiedSettings.defaultPermissionMode, "ask");
  assert.equal(
    await app.evaluate(`localStorage.getItem(${JSON.stringify(LOCAL_STORAGE_KEY)})`),
    localStorageValue,
  );
  const skills = await app.invoke(IPC.invoke.skillList, { level: "global" });
  assert.ok(skills.skills.some((skill) => skill.id === skillId));
  const session = (await app.invoke(IPC.invoke.sessionGet, { id: sessionId })).session;
  assert.ok(session.messages.some((message) => message.content === assistantMessage));
  verifiedPlugins = (await app.invoke(IPC.invoke.pluginList)).plugins;
  assertPluginState(verifiedPlugins, ENABLED_PLUGIN_ID, true, project);
  assertPluginState(verifiedPlugins, DISABLED_PLUGIN_ID, false);
  assertPluginState(verifiedPlugins, OFFICE_RUNTIME_ID, true, project);
} finally {
  await app.stop();
}

assert.equal(
  (await readFile(join(project, PROJECT_FILE), "utf8")).trim(),
  "Retain this project through 0.25.0.",
);
const schema = sqliteSchema(dataRoot);
assert.equal(schema, 34);

const backupRoot = join(stateRoot, "backup");
await mkdir(backupRoot, { recursive: true, mode: 0o700 });
const backup = {
  home: join(backupRoot, "home"),
  project: join(backupRoot, "project"),
  ...(mode === "custom" ? { custom: join(backupRoot, "custom") } : {}),
};
await cp(home, backup.home, {
  recursive: true,
  preserveTimestamps: true,
  verbatimSymlinks: true,
});
await cp(project, backup.project, {
  recursive: true,
  preserveTimestamps: true,
  verbatimSymlinks: true,
});
if (mode === "custom") {
  await cp(customRoot, backup.custom, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });
}

const manifest = {
  schemaVersion: 1,
  kind: `pie-code-${VERSION}-${mode}-kylin-arm64-upgrade-baseline`,
  createdAt,
  application: {
    version: VERSION,
    buildCommit: BUILD_COMMIT,
    package: debName,
    packageSha256: PUBLISHED_DEB_SHA256,
    executable: appBin,
    host: hostBin,
  },
  target: {
    platform: process.platform,
    arch: process.arch,
    kernelRelease: release(),
    isolation: "loopback-only-network-namespace",
    osRelease: await readOptional("/etc/os-release"),
    kylinBuild: await readOptional("/etc/kylin-build"),
  },
  storage: {
    mode,
    managed: verifiedStorage.managed,
    dataPath: dataRoot,
    browserPath: browserRoot,
    storagePointer,
    defaultDataPath: defaultData,
    defaultBrowserPath: defaultBrowser,
  },
  sqlite: {
    path: join(dataRoot, "pi.sqlite"),
    schemaVersion: schema,
    sha256: await sha256File(join(dataRoot, "pi.sqlite")),
  },
  settings: {
    theme: verifiedSettings.theme,
    language: verifiedSettings.language,
    defaultPermissionMode: verifiedSettings.defaultPermissionMode,
    localStorage: {
      key: LOCAL_STORAGE_KEY,
      value: localStorageValue,
    },
  },
  userData: {
    project,
    projectFile: join(project, PROJECT_FILE),
    session: {
      id: sessionId,
      userMessage,
      assistantMessage,
      completed: true,
    },
    skill: {
      id: skillId,
      path: skillPath,
    },
  },
  plugins: {
    enabled: describePlugin(verifiedPlugins, ENABLED_PLUGIN_ID, {
      privateDataPath: join(
        dataRoot,
        "plugins",
        "data",
        ENABLED_PLUGIN_ID,
        "settings.json",
      ),
      privateData,
    }),
    disabled: describePlugin(verifiedPlugins, DISABLED_PLUGIN_ID),
    officeRuntime: describePlugin(verifiedPlugins, OFFICE_RUNTIME_ID),
  },
  backup: {
    root: backupRoot,
    roots: backup,
    integrity: Object.fromEntries(
      await Promise.all(
        Object.entries(backup).map(async ([name, path]) => [
          name,
          await fingerprintTree(path),
        ]),
      ),
    ),
    restore:
      mode === "default"
        ? "Quit Pie Code, restore backup/home to the saved home path, then relaunch."
        : "Quit Pie Code, restore backup/home and backup/custom to their saved paths, then relaunch.",
  },
};
await writeJson(join(stateRoot, "manifest.json"), manifest, 0o600);
console.log(
  `PASS: prepared ${mode} Pie Code ${VERSION} Kylin ARM64 upgrade baseline at ${stateRoot}`,
);
console.log(`Schema ${schema}; backup ${backupRoot}; manifest ${join(stateRoot, "manifest.json")}`);

function assertPluginState(plugins, id, enabled, projectPath) {
  const plugin = plugins.find((entry) => entry.id === id);
  assert.ok(plugin, `Missing plugin ${id}`);
  assert.equal(plugin.enabled, enabled, `Unexpected enabled state for ${id}`);
  if (projectPath) {
    assert.deepEqual(plugin.scope, { mode: "projects", projects: [projectPath] });
  }
}

function describePlugin(plugins, id, extra = {}) {
  const plugin = plugins.find((entry) => entry.id === id);
  assert.ok(plugin, `Missing plugin ${id}`);
  return {
    id,
    enabled: plugin.enabled,
    scope: plugin.scope,
    bundled: Boolean(plugin.bundled),
    status: plugin.status,
    ...extra,
  };
}

async function writeFixturePlugin(directory, id, name, marker) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeJson(join(directory, "manifest.json"), {
    schemaVersion: 1,
    id,
    name,
    version: "1.0.0",
    main: "main.js",
    description: "Synthetic plugin used by the Pie Code upgrade baseline.",
    contributes: {
      settings: [
        {
          key: "baselineMarker",
          title: "Baseline marker",
          type: "string",
          default: "",
        },
      ],
    },
    permissions: [],
    activationEvents: ["onStartup"],
  });
  await writeFile(
    join(directory, "main.js"),
    `const marker = ${JSON.stringify(marker)};\n` +
      "async function onLoad() {\n" +
      "  const settings = await pi.plugin.getSettings();\n" +
      "  if (settings.baselineMarker !== marker) {\n" +
      "    await pi.plugin.setSettings({ baselineMarker: marker });\n" +
      "  }\n" +
      "}\n\n" +
      "module.exports = { onLoad };\n",
    { mode: 0o600 },
  );
}

async function bootApp() {
  let output = "";
  const desktop = spawn(
    appBin,
    ["--remote-debugging-port=0"],
    {
      cwd: dirname(appBin),
      env: appEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  for (const stream of [desktop.stdout, desktop.stderr]) {
    stream.on("data", (chunk) => {
      output += chunk;
    });
  }
  const exited = once(desktop, "exit");
  try {
    const endpoint = await until(() => {
      if (desktop.exitCode !== null) {
        throw new Error(`Pie Code exited during startup:\n${output.slice(-4000)}`);
      }
      return /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1];
    }, "desktop debugger");
    const renderer = await until(async () => {
      const pages = await fetch(`http://127.0.0.1:${endpoint}/json/list`).then(
        (response) => response.json(),
      );
      return pages.find(
        (page) => page.type === "page" && /renderer\/index\.html$/.test(page.url),
      );
    }, "desktop renderer").catch((error) => {
      throw new Error(`${error.message}\n${output.slice(-4000)}`);
    });
    const socket = new WebSocket(renderer.webSocketDebuggerUrl);
    await once(socket, "open");
    let sequence = 0;
    const evaluate = async (expression) => {
      const id = ++sequence;
      const reply = await new Promise((resolveReply, reject) => {
        const timer = setTimeout(() => {
          socket.removeEventListener("message", receive);
          reject(new Error("Desktop evaluation timed out."));
        }, 10_000);
        function receive(event) {
          const value = JSON.parse(event.data);
          if (value.id !== id) return;
          socket.removeEventListener("message", receive);
          clearTimeout(timer);
          resolveReply(value);
        }
        socket.addEventListener("message", receive);
        socket.send(JSON.stringify({
          id,
          method: "Runtime.evaluate",
          params: { expression, awaitPromise: true, returnByValue: true },
        }));
      });
      assert.ok(
        reply.result && !reply.result.exceptionDetails,
        JSON.stringify(reply),
      );
      return reply.result.result.value;
    };
    const wire = (channel, ...args) =>
      evaluate(
        "window.piDesktop.invoke(..." + JSON.stringify([channel, ...args]) + ")",
      );
    await until(
      () => evaluate('typeof window.piDesktop?.invoke === "function"'),
      "preload IPC bridge",
    );
    await until(async () => {
      const result = await wire(IPC.invoke.appGetVersion);
      return Boolean(result?.data?.hostVersion);
    }, "healthy Host");
    const invoke = async (channel, ...args) => {
      const reply = await wire(channel, ...args);
      assert.equal(reply.ok, true, `${channel}: ${JSON.stringify(reply.error)}`);
      return reply.data;
    };
    return {
      desktop,
      exited,
      evaluate,
      invoke,
      async stop() {
        socket.close();
        if (desktop.exitCode === null && desktop.signalCode === null) {
          desktop.kill("SIGTERM");
          await Promise.race([exited, delay(5000, undefined, { ref: false })]);
        }
        if (desktop.exitCode === null && desktop.signalCode === null) {
          desktop.kill("SIGKILL");
          await exited;
        }
      },
    };
  } catch (error) {
    if (desktop.exitCode === null && desktop.signalCode === null) {
      desktop.kill("SIGKILL");
      await exited;
    }
    throw error;
  }
}

async function until(check, label, attempts = 150) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await check();
    if (result) return result;
    await delay(200);
  }
  throw new Error(`Timed out: ${label}`);
}

async function waitForPluginSettings(path, marker) {
  return until(async () => {
    try {
      const text = await readFile(path, "utf8");
      const value = JSON.parse(text);
      return value.baselineMarker === marker
        ? { path, sha256: sha256Text(text), value }
        : false;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }, "enabled plugin private settings");
}

function sqliteSchema(dataRoot) {
  const database = new DatabaseSync(join(dataRoot, "pi.sqlite"), {
    readOnly: true,
  });
  try {
    return database.prepare("PRAGMA user_version").get().user_version;
  } finally {
    database.close();
  }
}

async function fingerprintTree(root) {
  const lines = [];
  let files = 0;
  let bytes = 0;
  async function walk(directory, prefix = "") {
    const names = (await readdir(directory)).sort();
    for (const name of names) {
      const full = join(directory, name);
      const relative = prefix ? join(prefix, name) : name;
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        lines.push(`link\0${relative}\0${await readlink(full)}`);
      } else if (info.isDirectory()) {
        lines.push(`directory\0${relative}`);
        await walk(full, relative);
      } else if (info.isFile()) {
        files += 1;
        bytes += info.size;
        lines.push(`file\0${relative}\0${info.size}\0${await sha256File(full)}`);
      } else {
        throw new Error(`Unsupported backup entry: ${full}`);
      }
    }
  }
  await walk(root);
  return {
    sha256: sha256Text(lines.join("\n")),
    files,
    bytes,
  };
}

async function sha256File(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

function sha256Text(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function writeJson(path, value, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode });
  await chmod(path, mode);
}

async function assertNewPath(path, label) {
  try {
    await access(path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error(`${label} already exists: ${path}`);
}

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
