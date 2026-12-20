#!/usr/bin/env node
/**
 * Prepare an isolated Pie Code 0.24.0 upgrade sample on Kylin ARM64.
 *
 * The sample keeps user data outside the release checkout, captures a
 * recoverable backup, and writes the observed schema/plugin/runtime state to
 * manifest.json for later 0.25.0 upgrade verification.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  access, chmod, cp, lstat, mkdir, readFile, readdir, readlink, writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { networkInterfaces, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { bindingForCustomModel } from "../packages/shared/dist/model-catalog.js";
import { IPC } from "../packages/shared/dist/protocol.js";
import { Host } from "./e2e/host.mjs";
import { launchPieCodeDesktop } from "./e2e/pie-code-desktop.mjs";
import { waitFor } from "./e2e/wait.mjs";

const VERSION = "0.24.0";
const BUILD_COMMIT = "509c369c9960174bded6107717ed0472ae6ecc1e";
const PUBLISHED_DEB_SHA256 =
  "7255b1fafd2800e05cf0d217907f56652fee3e28723a27e30e6e3121d7e08933";
const OFFICE_RUNTIME_ID = "pie.office-runtime";
const ENABLED_PLUGIN_ID = "e2e.upgrade-baseline-enabled";
const DISABLED_PLUGIN_ID = "e2e.upgrade-baseline-disabled";
const LOCAL_STORAGE_KEY = "pie-code-upgrade-baseline";
const PROJECT_FILE = "baseline-project.txt";
const MODEL_ID = "baseline-model";
const MODEL_PORT = 11434;
const COMPLETION_PROMPT = "Complete the offline upgrade baseline turn.";
const COMPLETION_REPLY = "The offline baseline turn completed.";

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
const layouts = {
  default: {
    dataRoot: defaultData,
    browserRoot: defaultBrowser,
    storagePointer: undefined,
    backupSources: { home, project },
    restore:
      "Quit Pie Code, restore backup/home and backup/project to their saved paths, then relaunch.",
  },
  custom: {
    dataRoot: join(customRoot, "data"),
    browserRoot: join(customRoot, "browser"),
    storagePointer: join(defaultBrowser, "storage-location.json"),
    backupSources: { home, project, custom: customRoot },
    restore:
      "Quit Pie Code, restore backup/home, backup/custom, and backup/project to their saved paths, then relaunch.",
  },
};
const layout = layouts[mode];
const { dataRoot, browserRoot } = layout;
const pluginSourceRoot = join(sampleRoot, "plugin-sources");

await mkdir(stateRoot, { recursive: true, mode: 0o700 });
await Promise.all([
  mkdir(home, { recursive: true, mode: 0o700 }),
  mkdir(project, { recursive: true, mode: 0o700 }),
]);
await writeFile(join(project, PROJECT_FILE), "Retain this project through 0.25.0.\n");

if (layout.storagePointer) {
  await Promise.all([
    mkdir(dataRoot, { recursive: true, mode: 0o700 }),
    mkdir(browserRoot, { recursive: true, mode: 0o700 }),
  ]);
  await mkdir(dirname(layout.storagePointer), { recursive: true, mode: 0o700 });
  await writeJson(layout.storagePointer, {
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
const localStorageValue = `${mode}-${VERSION}-local-storage`;
const sampleMarker = `pie-code-baseline-${process.pid}-${Date.now()}`;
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
  const { provider } = await setupHost.call("providers.create", {
    name: "Upgrade baseline loopback model",
    vendorKey: "custom",
    baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`,
    authKind: "none",
    apiStyle: "chat_completions",
    defaultModelId: MODEL_ID,
    models: [bindingForCustomModel(MODEL_ID)],
  });
  const { session } = await setupHost.call("session.create", {
    title: "Retained completed baseline session",
    projectPath: project,
    mode: "agent",
    permissionMode: "ask",
    providerId: provider.id,
    modelId: MODEL_ID,
  });
  sessionId = session.id;
  await setupHost.call("plugins.installFromPath", {
    path: join(pluginSourceRoot, ENABLED_PLUGIN_ID),
    enable: false,
  });
  await setupHost.call("plugins.installFromPath", {
    path: join(pluginSourceRoot, DISABLED_PLUGIN_ID),
    enable: false,
  });
} finally {
  await setupHost.stop();
}

const appEnv = {
  PATH: process.env.PATH,
  HOME: home,
  DISPLAY: process.env.DISPLAY,
  XAUTHORITY: process.env.XAUTHORITY,
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  LANG: process.env.LANG || "C.UTF-8",
  PI_CODE_E2E_BASELINE_SAMPLE: sampleMarker,
};
delete appEnv.XDG_CONFIG_HOME;

const modelServer = await startModelServer();
let app;
try {
  app = await launchPieCodeDesktop({
    executable: appBin,
    cwd: dirname(appBin),
    env: appEnv,
  });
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
  await app.invoke(IPC.invoke.agentPrompt, {
    sessionId,
    content: COMPLETION_PROMPT,
  });
  await waitFor(
    async () => {
      if (modelServer.error()) throw modelServer.error();
      const { session } = await app.invoke(IPC.invoke.sessionGet, {
        id: sessionId,
      });
      return session.messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content === COMPLETION_REPLY &&
          message.status === "complete",
      );
    },
    30_000,
    "completed baseline model turn",
    150,
  );
  const { runningSessionIds } = await app.invoke(IPC.invoke.sessionList);
  assert.ok(
    !runningSessionIds.includes(sessionId),
    "The baseline model turn must be settled before the sample is saved.",
  );
  await app.evaluate(
    `localStorage.setItem(${JSON.stringify(LOCAL_STORAGE_KEY)}, ${JSON.stringify(localStorageValue)})`,
  );
} finally {
  try {
    await app?.quit();
  } finally {
    await closeServer(modelServer.server);
    await waitForNoMarkedProcesses(sampleMarker);
  }
}

const privateData = await waitForPluginSettings(
  join(dataRoot, "plugins", "data", ENABLED_PLUGIN_ID, "settings.json"),
  enabledMarker,
);

app = await launchPieCodeDesktop({
  executable: appBin,
  cwd: dirname(appBin),
  env: appEnv,
});
let verifiedPlugins;
let verifiedPrompt;
let verifiedReply;
let verifiedSession;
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
  verifiedSession = (
    await app.invoke(IPC.invoke.sessionGet, { id: sessionId })
  ).session;
  verifiedPrompt = verifiedSession.messages.find(
    (message) =>
      message.role === "user" && message.content === COMPLETION_PROMPT,
  );
  verifiedReply = verifiedSession.messages.find(
    (message) =>
      message.role === "assistant" &&
      message.content === COMPLETION_REPLY &&
      message.status === "complete",
  );
  assert.ok(verifiedPrompt, "The completed turn lost its user message.");
  assert.ok(verifiedReply, "The completed turn lost its settled assistant reply.");
  assert.ok(
    !(await app.invoke(IPC.invoke.sessionList)).runningSessionIds.includes(sessionId),
  );
  verifiedPlugins = (await app.invoke(IPC.invoke.pluginList)).plugins;
  assertPluginState(verifiedPlugins, ENABLED_PLUGIN_ID, true, project);
  assertPluginState(verifiedPlugins, DISABLED_PLUGIN_ID, false);
  assertPluginState(verifiedPlugins, OFFICE_RUNTIME_ID, true, project);
} finally {
  await app.quit();
  await waitForNoMarkedProcesses(sampleMarker);
}

assert.equal(
  (await readFile(join(project, PROJECT_FILE), "utf8")).trim(),
  "Retain this project through 0.25.0.",
);
const schema = sqliteSchema(dataRoot);
assert.equal(schema, 34);

const backupRoot = join(stateRoot, "backup");
await mkdir(backupRoot, { recursive: true, mode: 0o700 });
const backup = Object.fromEntries(
  Object.keys(layout.backupSources).map((name) => [
    name,
    join(backupRoot, name),
  ]),
);
for (const [name, source] of Object.entries(layout.backupSources)) {
  await cp(source, backup[name], {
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
    storagePointer: layout.storagePointer,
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
      prompt: COMPLETION_PROMPT,
      reply: COMPLETION_REPLY,
      userMessageId: verifiedPrompt.id,
      assistantMessageId: verifiedReply.id,
      assistantStatus: verifiedReply.status,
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
    restore: layout.restore,
  },
};
await writeJson(join(stateRoot, "manifest.json"), manifest);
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

async function waitForPluginSettings(path, marker) {
  return waitFor(
    async () => {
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
    },
    30_000,
    "enabled plugin private settings",
    200,
  );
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

async function startModelServer() {
  let modelError;
  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/v1/models") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ data: [{ id: MODEL_ID }] }));
        return;
      }
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const payload = JSON.parse(raw);
      assert.equal(payload.model, MODEL_ID);
      const user = payload.messages.findLast((message) => message.role === "user");
      assert.equal(user?.content, COMPLETION_PROMPT);
      const frame = (delta, reason) =>
        "data: " +
        JSON.stringify({
          id: "pie-code-upgrade-baseline",
          object: "chat.completion.chunk",
          created: 1,
          model: MODEL_ID,
          choices: [{ index: 0, delta, finish_reason: reason }],
        }) +
        "\n\n";
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        frame({ role: "assistant", content: COMPLETION_REPLY }, null) +
          frame({}, "stop") +
          "data: [DONE]\n\n",
      );
    } catch (error) {
      modelError = error;
      response.writeHead(400).end("Invalid baseline model request");
    }
  });
  server.listen(MODEL_PORT, "127.0.0.1");
  await once(server, "listening");
  return { server, error: () => modelError };
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error) rejectClose(error);
      else resolveClose();
    });
  });
}

async function waitForNoMarkedProcesses(marker) {
  const needle = Buffer.from(`\0PI_CODE_E2E_BASELINE_SAMPLE=${marker}\0`);
  await waitFor(
    async () => {
      for (const entry of await readdir("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          if ((await readFile(`/proc/${entry}/environ`)).includes(needle)) {
            return false;
          }
        } catch (error) {
          if (["ENOENT", "ESRCH", "EACCES"].includes(error.code)) continue;
          throw error;
        }
      }
      return true;
    },
    10_000,
    "sample process quiescence",
    100,
  );
}

async function sha256File(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

function sha256Text(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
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
