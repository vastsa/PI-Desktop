import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

const { build } = createRequire(new URL("../../../packages/agent-runtime/package.json", import.meta.url))("esbuild");
const storageDirectory = fileURLToPath(new URL("../electron/main/storage/", import.meta.url));
const result = await build({
  stdin: { contents: ['files', 'preferences', 'bootstrap', 'startup-recovery', 'ipc'].map((name) => `export * from "./${name}";`).join("\n") + '\nexport { IPC } from "@pi-desktop/shared";\nexport { catalogs } from "@pi-desktop/i18n";', resolveDir: storageDirectory, loader: "ts" },
  bundle: true, platform: "node", format: "esm", write: false,
  alias: { "original-fs": "node:fs" },
  plugins: [{ name: "external-storage-boundaries", setup(builder) {
    builder.onResolve({ filter: /^@pi-desktop\/shared$/ }, () => ({ path: fileURLToPath(new URL("../../../packages/shared/src/protocol.ts", import.meta.url)) }));
    builder.onResolve({ filter: /^@pi-desktop\/i18n$/ }, () => ({ path: fileURLToPath(new URL("../../../packages/i18n/src/index.ts", import.meta.url)) }));
    builder.onResolve({ filter: /^(electron|node:child_process)$|host-process$/ }, (args) => {
      if (args.path === "node:child_process" && args.importer.endsWith("link-types.ts")) return { path: args.path, external: true };
      return { path: args.path, namespace: "storage-test-boundary" };
    });
    builder.onLoad({ filter: /.*/, namespace: "storage-test-boundary" }, (args) => {
      if (args.path === "electron") return { contents: "export const app = globalThis.__storageHarness.app; export const dialog = globalThis.__storageHarness.dialog; export const BrowserWindow = globalThis.__storageHarness.BrowserWindow;" };
      if (args.path === "node:child_process") return { contents: "export function execFile(command, args, options, callback) { globalThis.__storageHarness.execFile(command, args, options, callback); }" };
      return { contents: "export function resolveHostBinary() { return '/fake/host-core'; }" };
    });
  } }],
});

const exitSignal = new Error("test process exited");
const harness = {
  anchor: "", selection: null, selections: [], paths: [], windows: [], errors: [], messageBoxes: [], messageResponses: [], restarts: 0, hostError: null,
  app: { getPath: (name) => name === "temp" ? maintenanceTemp : harness.anchor, getLocale: () => "en", setPath: (...value) => harness.paths.push(value), whenReady: async () => {}, relaunch: () => { harness.restarts++; }, exit: () => { throw exitSignal; } },
  dialog: {
    showOpenDialog: async () => {
      const selected = harness.selections.length ? harness.selections.shift() : harness.selection;
      return { canceled: selected === null, filePaths: selected === null ? [] : [selected] };
    },
    showMessageBox: async (...value) => {
      const options = value.at(-1);
      harness.messageBoxes.push(options);
      if (options?.type === "error") harness.errors.push(value);
      return { response: harness.messageResponses.shift() ?? 0 };
    },
  },
  BrowserWindow: class {
    constructor(options) { this.options = options; this.scripts = []; harness.windows.push(this); this.webContents = { setWindowOpenHandler: () => {}, on: () => {}, executeJavaScript: async (script) => { this.scripts.push(script); } }; }
    setMenu() {}
    async loadURL(url) { this.url = url; }
    isDestroyed() { return false; }
  },
  execFile: (_command, args, _options, callback) => {
    harness.hostCalls.push(args);
    callback(harness.hostError, "", "");
  },
};
globalThis.__storageHarness = harness;
const bundleDirectory = await mkdtemp(join(tmpdir(), "pi-storage-bundle-"));
const maintenanceTemp = await mkdtemp(join(tmpdir(), "pi-storage-session-"));
after(() => Promise.all([
  rm(bundleDirectory, { recursive: true, force: true }),
  rm(maintenanceTemp, { recursive: true, force: true }),
]));
const bundleFile = join(bundleDirectory, "storage-maintenance.mjs");
await writeFile(bundleFile, result.outputFiles[0].text);
const storage = await import(pathToFileURL(bundleFile).href);

async function fixture(t, { dataMissing = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-storage-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roots = { data: join(root, "old-data"), browser: join(root, "old-browser") };
  const target = join(root, "destination");
  const anchor = roots.browser;
  await Promise.all([mkdir(roots.browser), mkdir(target), ...(dataMissing ? [] : [mkdir(roots.data)])]);
  return { root, roots, target, anchor };
}
async function put(path, contents = "preserve this data", mode = 0o600) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, { mode });
  return path;
}
async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
const hash = (buffer) => createHash("sha256").update(buffer).digest("hex");
// Chromium names the single-instance lock `lockfile` on Windows and
// `SingletonLock` elsewhere, so a real installation anchor holds whichever name
// its platform uses. Both are covered here on every platform: the cleanup and
// the migration inventory must skip either name regardless of the host, and the
// unit-test lane only runs on Linux. Fixturing the POSIX name alone is what let
// the Windows delete failure ship.
const installLockNames = ["lockfile", "SingletonLock"];
const migrate = (value, overrides = {}) => storage.migrateFiles({ source: value.roots, target: value.target, anchor: value.anchor, id: randomUUID(), progress: () => {}, relocate: async () => {}, ...overrides });
function resetHarness(anchor) {
  harness.anchor = anchor; harness.paths = []; harness.windows = []; harness.errors = [];
  harness.selections = []; harness.messageBoxes = []; harness.messageResponses = [];
  harness.restarts = 0; harness.hostError = null; harness.selection = null;
  harness.hostCalls = [];
}
function registerHandlers() {
  const handlers = new Map();
  storage.registerStorageIpc({ registrar: { handleWithEvent: (channel, handler) => handlers.set(channel, handler), handleMainWindow: (channel, handler) => handlers.set(channel, async (event, ...args) => { if (event !== "main") throw new Error("untrusted sender"); return handler(...args); }), assertMainWindowSender: (event) => { if (event !== "main") throw new Error("untrusted sender"); } }, getMainWindow: () => ({}), restart: () => { harness.restarts++; } });
  return (channel, input, event = "main") => handlers.get(storage.IPC.invoke[channel])(event, input);
}

// Fail one real filesystem operation. Built-in ESM bindings must see the
// replacement only while this isolated bootstrap is running.
async function interruptBootstrap(t, start, method, matches) {
  const original = fs[method];
  let interrupted = false;
  const hook = t.mock.method(fs, method, (...args) => {
    if (!interrupted && matches(method === "renameSync" ? args[1] : args[0])) {
      interrupted = true;
      throw new Error("interrupted bootstrap write");
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(start(), (error) => error === exitSignal);
    assert.equal(interrupted, true);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const source of ["fresh", "v1", "settings"]) {
  const steps = source === "fresh" ? ["data", "browser", "agent", "agents"] : ["agents"];
  for (const step of [...steps, "origin", "pointer"]) {
    test(`portable ${source} enrollment resumes after a failed ${step} write`, async (t) => {
      const { target, anchor, roots } = await fixture(t);
      resetHarness(anchor);
      const marker = join(target, "portable-data");
      await mkdir(marker);
      const pointer = join(target, storage.STORAGE_PREFERENCE_FILE);
      const base = source === "v1" ? join(target, "existing") : marker;
      const pair = { data: join(base, "data"), browser: join(base, "browser") };
      if (source !== "fresh") {
        await put(join(pair.data, "sessions/current"), "original");
        await mkdir(pair.browser);
        const file = source === "v1" ? pointer : join(anchor, storage.STORAGE_PREFERENCE_FILE);
        storage.writeStoragePreferences(file, { version: 1, roots: pair, backups: [roots] });
      }
      const start = () => storage.prepareStorage(roots.data, false, target);
      const files = { origin: join(pair.data, storage.PORTABLE_ORIGIN), pointer };
      const path = files[step] ?? join(marker, step);
      await interruptBootstrap(t, start, files[step] ? "renameSync" : "mkdirSync", (dest) => dest === path);
      if (source === "v1") assert.equal(JSON.parse(await readFile(pointer, "utf8")).version, 1);
      else assert.equal(await exists(pointer), false);
      const resumed = await start();
      assert.deepEqual(resumed.preferences.roots, pair);
      assert.deepEqual((await start()).preferences.backups, source === "settings" ? [roots] : []);
      if (source !== "fresh") assert.equal(await readFile(join(pair.data, "sessions/current"), "utf8"), "original");
      assert.equal(JSON.parse(await readFile(pointer, "utf8")).version, 2);
    });
  }
}

test("partial portable enrollment never adopts unrelated data or an unclaimed origin", async (t) => {
  const { target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  const marker = join(target, "portable-data");
  await mkdir(marker);
  const start = () => storage.prepareStorage(roots.data, false, target);
  const pointer = join(target, storage.STORAGE_PREFERENCE_FILE);
  await interruptBootstrap(t, start, "renameSync", (path) => path === pointer);
  const foreign = await put(join(marker, "data/sessions/current"), "foreign");
  await assert.rejects(start(), (error) => error === exitSignal);
  assert.equal(await readFile(foreign, "utf8"), "foreign");
  await rm(dirname(foreign), { recursive: true });
  const origin = join(marker, "data", storage.PORTABLE_ORIGIN);
  const unrelated = JSON.stringify({ version: 1, id: randomUUID(), data: dirname(origin) });
  await writeFile(origin, unrelated);
  await assert.rejects(start(), (error) => error === exitSignal);
  assert.equal(await readFile(origin, "utf8"), unrelated);
  assert.equal(await exists(pointer), false);
});

for (const step of ["journal", "origin", "pointer", "retirement"]) {
  test(`portable migration keeps its commit boundary on ${step} failure`, async (t) => {
    const { root, target, anchor, roots } = await fixture(t);
    resetHarness(anchor);
    const launcher = join(root, "app");
    await mkdir(join(launcher, "portable-data"), { recursive: true });
    const start = () => storage.prepareStorage(roots.data, false, launcher);
    const first = await start();
    await put(join(first.preferences.roots.data, "sessions/current"), "original");
    const pointer = join(launcher, storage.STORAGE_PREFERENCE_FILE);
    const original = await readFile(pointer, "utf8");
    const schedule = async () => {
      harness.selection = target;
      const invoke = registerHandlers();
      await invoke("storageChoose");
      await invoke("storageMigrate", { path: target, language: "en" });
    };
    await schedule();
    const job = storage.readStoragePreferences(first.file, roots).pending;
    const files = { origin: join(target, "data", storage.PORTABLE_ORIGIN), pointer, retirement: first.file };
    let pending;
    await interruptBootstrap(t, start, "renameSync", (path) => {
      const match = step === "journal" ? dirname(path) === dirname(first.file) && path !== first.file : path === files[step];
      if (match) pending = storage.readStoragePreferences(first.file, roots).pending;
      return match;
    });
    assert.deepEqual(pending, job, "a crash before publication must leave the job resumable");
    if (step !== "retirement") {
      assert.equal(await readFile(pointer, "utf8"), original);
      assert.deepEqual((await start()).preferences.failedMigration, job);
      await schedule();
      assert.equal(storage.readStoragePreferences(first.file, roots).pending.id, job.id);
      await assert.rejects(start(), (error) => error === exitSignal);
      assert.equal(storage.readStoragePreferences(first.file, roots).pending, undefined);
    } else assert.equal(harness.errors.length, 0, "a published migration must not be reported as failed");
    const next = await start();
    assert.equal(next.preferences.roots.data, join(target, "data"));
    assert.equal(await readFile(join(next.preferences.roots.data, "sessions/current"), "utf8"), "original");
    assert.deepEqual(next.preferences.backups, [first.preferences.roots]);
  });
}

test("an ordinary Settings migration into portable-data finishes before portable enrollment", async (t) => {
  const { target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  const start = () => storage.prepareStorage(roots.data, false, target);
  const initial = await start();
  assert.deepEqual(initial.preferences.roots, roots);
  assert.equal(initial.agentDir, undefined);
  await put(join(roots.data, "sessions/example"), "previous profile");
  const invoke = registerHandlers();
  harness.selection = join(target, "portable-data");
  await invoke("storageChoose");
  await invoke("storageMigrate", { path: harness.selection, language: "en" });
  await assert.rejects(start(), (error) => error === exitSignal);
  const next = await start();
  assert.equal(await readFile(join(next.preferences.roots.data, "sessions/example"), "utf8"), "previous profile");
  assert.equal(next.agentDir, join(target, "portable-data/agent"));
  assert.deepEqual(next.preferences.backups, [roots]);
  assert.deepEqual(JSON.parse(await readFile(join(target, storage.STORAGE_PREFERENCE_FILE), "utf8")).roots,
    { data: "portable-data/data", browser: "portable-data/browser" });
  assert.deepEqual((await start()).preferences.backups, [roots], "local backup history survives another launch");
  resetHarness(join(dirname(anchor), "another machine"));
  assert.deepEqual((await start()).preferences.backups, [], "cleanup authority does not travel");
  await assert.rejects(registerHandlers()("storageRemoveBackup", { language: "en" }), /No old storage backup/);
});

test("installed backup cleanup cannot delete a profile adopted by the portable launcher", async (t) => {
  const { root, target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  const marker = join(target, "portable-data");
  await mkdir(marker);
  const portable = await storage.prepareStorage(roots.data, false, target);
  const session = await put(join(portable.preferences.roots.data, "sessions/a"), "portable");
  const installed = { data: join(root, "installed/data"), browser: join(root, "installed/browser") };
  await mkdir(installed.data, { recursive: true });
  await mkdir(installed.browser);
  storage.writeStoragePreferences(join(anchor, storage.STORAGE_PREFERENCE_FILE), {
    version: 1, roots: installed, backups: [portable.preferences.roots],
  });
  const start = () => storage.prepareStorage(roots.data, false);
  await start();
  await registerHandlers()("storageRemoveBackup", { language: "en" });
  await assert.rejects(start(), (error) => error === exitSignal);
  assert.equal(await readFile(session, "utf8"), "portable");
  assert.match((await start()).preferences.lastError, /active storage/);
});

test("a marker alone never replaces an existing profile or bypasses recovery", async (t) => {
  const { root, target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  const marker = join(target, "portable-data");
  await mkdir(marker);
  const start = () => storage.prepareStorage(roots.data, false, target);
  const session = await put(join(roots.data, "pi.sqlite"), "original");
  assert.deepEqual((await start()).preferences.roots, roots);
  assert.equal(await readFile(session, "utf8"), "original");
  await rm(session);
  const file = join(anchor, storage.STORAGE_PREFERENCE_FILE);
  const custom = { data: join(root, "custom/data"), browser: join(root, "custom/browser") };
  await mkdir(custom.data, { recursive: true });
  await mkdir(custom.browser);
  storage.writeStoragePreferences(file, { version: 1, roots: custom, backups: [] });
  assert.deepEqual((await start()).preferences.roots, custom);
  const failedMigration = { id: randomUUID(), kind: "migrate", target: marker, language: "en" };
  storage.writeStoragePreferences(file, { version: 1, roots, backups: [], failedMigration });
  assert.deepEqual((await start()).preferences.failedMigration, failedMigration);
  storage.writeStoragePreferences(file, { version: 1, roots, backups: [] });
  await rm(roots.data, { recursive: true });
  harness.messageResponses.push(2);
  await assert.rejects(start(), (error) => error === exitSignal);
  assert.equal(harness.messageBoxes.at(-1).type, "warning");
  assert.equal(await exists(join(target, storage.STORAGE_PREFERENCE_FILE)), false);
  assert.equal(await exists(join(marker, "data")), false);
});

test("portable activation waits for existing installation maintenance", async (t) => {
  const { target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  const preferencesFile = join(anchor, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(preferencesFile, {
    version: 1, roots, backups: [], pending: { id: randomUUID(), kind: "cache", language: "en" },
  });
  await mkdir(join(target, "portable-data"));
  const start = () => storage.prepareStorage(roots.data, false, target);
  await assert.rejects(start(), (error) => error === exitSignal);
  assert.equal(await exists(join(target, storage.STORAGE_PREFERENCE_FILE)), false);
  assert.equal(JSON.parse(await readFile(preferencesFile, "utf8")).pending, undefined);
  const next = await start();
  assert.equal(next.preferences.roots.data, join(target, "portable-data/data"));
  assert.equal(next.preferences.pending, undefined);
});

test("portable storage moves with the launcher, without the installation pointer or its jobs", async (t) => {
  const { root, target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  const installed = await put(join(anchor, storage.STORAGE_PREFERENCE_FILE), JSON.stringify({ version: 1, roots, backups: [] }));
  await mkdir(join(target, "portable-data"));
  const first = await storage.prepareStorage(roots.data, false, target);
  assert.ok((await lstat(first.agentDir)).isDirectory());
  assert.ok((await lstat(first.agentsDir)).isDirectory());
  const data = join(target, "portable-data/data");
  assert.equal(first.preferences.roots.data, data);
  assert.equal(first.agentDir, join(target, "portable-data/agent"));
  assert.deepEqual(harness.paths, [["sessionData", join(target, "portable-data/browser")]]);
  const pointer = join(target, storage.STORAGE_PREFERENCE_FILE);
  const saved = JSON.parse(await readFile(pointer, "utf8"));
  assert.deepEqual(saved.roots, { data: "portable-data/data", browser: "portable-data/browser" });
  assert.deepEqual(await readFile(installed, "utf8"), JSON.stringify({ version: 1, roots, backups: [] }));
  await put(join(data, "sessions/example"), "chat");
  await put(join(first.agentsDir, "skills/example/SKILL.md"), "skill");
  storage.writeStoragePreferences(first.file, { ...first.preferences, pending: { id: randomUUID(), kind: "cache", language: "en" } });
  const moved = join(root, "different path");
  await rename(target, moved);
  resetHarness(join(root, "new installation"));
  harness.hostError = new Error("unable to rebase");
  await assert.rejects(storage.prepareStorage(roots.data, false, moved), (error) => error === exitSignal);
  const movedData = join(moved, "portable-data/data");
  assert.deepEqual(harness.hostCalls, [["--rebase-portable-data", data, movedData]]);
  assert.equal(JSON.parse(await readFile(join(movedData, ".pi-portable-origin.json"), "utf8")).data, data);
  harness.hostError = null;
  const next = await storage.prepareStorage(roots.data, false, moved);
  await storage.prepareStorage(roots.data, false, moved);
  assert.equal(harness.hostCalls.length, 2, "retry once and persist the new prefix");
  assert.equal(next.preferences.pending, undefined);
  assert.equal(await readFile(join(next.agentsDir, "skills/example/SKILL.md"), "utf8"), "skill");
  assert.equal(await readFile(join(next.preferences.roots.data, "sessions/example"), "utf8"), "chat");
  assert.equal(next.preferences.roots.browser, join(moved, "portable-data/browser"));
  assert.equal(next.agentDir, join(moved, "portable-data/agent"));
  const explicit = await storage.prepareStorage(roots.data, true, moved);
  assert.equal(explicit.preferences.roots.data, roots.data);
  assert.equal(explicit.agentDir, undefined);
});

test("portable startup adopts a local v1 pair but never imports backup removal authority", async (t) => {
  const { target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  const existing = { data: join(target, ".pi-desktop/data"), browser: join(target, ".pi-desktop/browser") };
  await mkdir(join(target, "portable-data"));
  await mkdir(existing.data, { recursive: true });
  await mkdir(existing.browser);
  const file = join(target, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(file, { version: 1, roots: existing, backups: [roots] });
  const next = await storage.prepareStorage(roots.data, false, target);
  assert.deepEqual(next.preferences.roots, existing);
  assert.deepEqual(next.preferences.backups, []);
  assert.equal(JSON.parse(await readFile(file, "utf8")).roots.data, ".pi-desktop/data");
});

test("portable storage rejects a linked marker and a missing marker for an existing profile", async (t) => {
  const { target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  const start = () => storage.prepareStorage(roots.data, false, target);
  const marker = join(target, "portable-data");
  await symlink(roots.data, marker, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(start(), (error) => error === exitSignal);
  assert.equal(await exists(join(roots.data, "data")), false);
  await rm(marker);
  await mkdir(marker);
  await start();
  await rename(marker, join(target, "disconnected"));
  await assert.rejects(start(), (error) => error === exitSignal);
});

test("portable pointers cannot request cleanup, escape the launcher or recreate missing data", async (t) => {
  const { target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  await mkdir(join(target, "portable-data"));
  const first = await storage.prepareStorage(roots.data, false, target);
  const file = join(target, storage.STORAGE_PREFERENCE_FILE);
  const saved = JSON.parse(await readFile(file, "utf8"));
  const start = () => storage.prepareStorage(roots.data, false, target);
  for (const invalid of [
    { ...saved, pending: { kind: "backup", id: randomUUID(), language: "en" } },
    { ...saved, roots },
    { ...saved, roots: { data: "../data", browser: "../browser" } },
    { ...saved, roots: { data: "C:data", browser: "C:browser" } },
  ]) {
    await writeFile(file, JSON.stringify(invalid));
    await assert.rejects(start(), (error) => error === exitSignal);
  }
  await writeFile(file, JSON.stringify(saved));
  await rm(first.preferences.roots.data, { recursive: true });
  await assert.rejects(start(), (error) => error === exitSignal);
  assert.equal(await exists(first.preferences.roots.data), false);
  assert.equal(harness.windows.length, 0);
});

test("portable Settings migration publishes the new location only after a verified copy", async (t) => {
  const { root, target, anchor, roots } = await fixture(t);
  resetHarness(anchor);
  const launcher = join(root, "app");
  await mkdir(join(launcher, "portable-data"), { recursive: true });
  const start = () => storage.prepareStorage(roots.data, false, launcher);
  const first = await start();
  await put(join(first.preferences.roots.data, "sessions/a"), "portable");
  const file = join(launcher, storage.STORAGE_PREFERENCE_FILE);
  const original = await readFile(file, "utf8");
  const invoke = registerHandlers();
  for (const path of [first.agentDir, join(first.agentsDir, "nested")]) {
    harness.selection = path;
    await invoke("storageChoose");
    await assert.rejects(invoke("storageMigrate", { path, language: "en" }), /separate/);
  }
  assert.equal(await exists(join(first.agentsDir, "nested")), false);
  harness.selection = target;
  await invoke("storageChoose");
  await invoke("storageMigrate", { path: target, language: "en" });
  assert.equal(await readFile(file, "utf8"), original);
  harness.hostError = new Error("relocation failed");
  await assert.rejects(start(), (error) => error === exitSignal);
  assert.equal(await readFile(file, "utf8"), original);
  const failed = await start();
  assert.deepEqual(failed.preferences.roots, first.preferences.roots);
  assert.equal(failed.preferences.failedMigration.target, target);
  harness.hostError = null;
  await invoke("storageChoose");
  await invoke("storageMigrate", { path: target, language: "en" });
  await assert.rejects(start(), (error) => error === exitSignal);
  const next = await start();
  assert.equal(next.agentDir, first.agentDir);
  assert.equal(next.agentsDir, first.agentsDir);
  assert.deepEqual(next.preferences.backups, [first.preferences.roots]);
  storage.writeStoragePreferences(join(anchor, storage.STORAGE_PREFERENCE_FILE), {
    version: 1, roots: first.preferences.roots, backups: [],
  });
  await invoke("storageRemoveBackup", { language: "en" });
  await assert.rejects(start(), (error) => error === exitSignal);
  const protectedProfile = await start();
  assert.match(protectedProfile.preferences.lastError, /overlaps active storage/);
  assert.deepEqual(protectedProfile.preferences.backups, [first.preferences.roots]);
  assert.equal(await readFile(join(first.preferences.roots.data, "sessions/a"), "utf8"), "portable");
  resetHarness(join(root, "another machine"));
  await assert.rejects(start(), (error) => error === exitSignal);
  assert.equal(next.preferences.roots.data, join(target, "data"));
  assert.equal(await readFile(join(target, "data/sessions/a"), "utf8"), "portable");
  assert.equal(JSON.parse(await readFile(file, "utf8")).roots.browser, join(target, "browser"));
});

test("missing default data prompts before creating a fresh profile and normalizes its pointer", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t, { dataMissing: true }); resetHarness(value.anchor);
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(file, {
    version: 1,
    roots: { ...value.roots, data: `${value.roots.data}${process.platform === "win32" ? "\\" : "/"}` },
    backups: [],
  });
  harness.messageResponses.push(0);

  const prepared = await storage.prepareStorage(value.roots.data, false);

  assert.equal(harness.messageBoxes.length, 1);
  assert.equal(harness.messageBoxes[0].buttons.length, 3, "create, select existing, or quit are explicit");
  assert.equal(await exists(value.roots.data), true);
  assert.deepEqual(prepared.preferences.roots, value.roots);
  assert.deepEqual(storage.readStoragePreferences(file, value.roots).roots, value.roots);
  assert.deepEqual(harness.paths, [["sessionData", value.roots.browser]]);
  assert.equal(harness.errors.length, 0);
});

test("first launch without a storage pointer does not trigger missing-profile recovery", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t, { dataMissing: true }); resetHarness(value.anchor);

  const prepared = await storage.prepareStorage(value.roots.data, false);

  assert.equal(harness.messageBoxes.length, 0);
  assert.equal(await exists(value.roots.data), false);
  assert.deepEqual(prepared.preferences.roots, value.roots);
  assert.deepEqual(harness.paths, [["sessionData", value.roots.browser]]);
});

test("Windows storage root comparison ignores case and separator differences", () => {
  assert.equal(
    storage.sameStoragePath("C:\\Users\\Lan\\.pi-desktop", "c:/users/lan/.pi-desktop/", "win32"),
    true,
  );
});

test("missing default data can adopt an existing storage root before boot", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t, { dataMissing: true }); resetHarness(value.anchor);
  const recovered = join(value.root, "existing-storage");
  const recoveredRoots = { data: join(recovered, "data"), browser: join(recovered, "browser") };
  await Promise.all([mkdir(recoveredRoots.data, { recursive: true }), mkdir(recoveredRoots.browser, { recursive: true })]);
  await put(join(recoveredRoots.data, "pi.sqlite"), "existing database");
  await put(join(recoveredRoots.browser, "Local Storage/current"), "browser state");
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(file, { version: 1, roots: value.roots, backups: [] });
  harness.selection = recovered;
  harness.messageResponses.push(1);

  const prepared = await storage.prepareStorage(value.roots.data, false);

  assert.equal(harness.messageBoxes[0].buttons.length, 3);
  assert.deepEqual(prepared.preferences.roots, recoveredRoots);
  assert.deepEqual(storage.readStoragePreferences(file, value.roots).roots, recoveredRoots);
  assert.deepEqual(harness.paths, [["sessionData", recoveredRoots.browser]]);
  assert.equal(await readFile(join(recoveredRoots.data, "pi.sqlite"), "utf8"), "existing database");
  assert.equal(await readFile(join(recoveredRoots.browser, "Local Storage/current"), "utf8"), "browser state");
  assert.equal(await exists(value.roots.data), false);
});

test("recovery can select a data directory and keep the installation browser profile", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t, { dataMissing: true }); resetHarness(value.anchor);
  const recoveredData = join(value.root, "recovered-data");
  await mkdir(recoveredData);
  await put(join(recoveredData, "pi.sqlite"), "existing database");
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(file, { version: 1, roots: value.roots, backups: [] });
  harness.selection = recoveredData;
  harness.messageResponses.push(1);

  const prepared = await storage.prepareStorage(value.roots.data, false);

  assert.deepEqual(prepared.preferences.roots, { data: recoveredData, browser: value.roots.browser });
  assert.equal(await readFile(join(recoveredData, "pi.sqlite"), "utf8"), "existing database");
  assert.deepEqual(harness.paths, [["sessionData", value.roots.browser]]);
});

test("recovery rejects a selected folder without an existing PI-Desktop database", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t, { dataMissing: true }); resetHarness(value.anchor);
  const invalidRoot = join(value.root, "not-a-profile");
  await mkdir(invalidRoot);
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(file, { version: 1, roots: value.roots, backups: [] });
  const before = await readFile(file);
  harness.selection = invalidRoot;
  harness.messageResponses.push(1, 1);

  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);

  assert.equal(harness.messageBoxes.length, 2);
  assert.match(harness.messageBoxes[1].message, /does not contain|doesn't contain/);
  assert.equal(await exists(value.roots.data), false);
  assert.equal(await exists(invalidRoot), true);
  assert.equal(harness.paths.length, 0);
  assert.deepEqual(await readFile(file), before);
});

test("dismissing default storage recovery exits without creating or switching data", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t, { dataMissing: true }); resetHarness(value.anchor);
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(file, { version: 1, roots: value.roots, backups: [] });
  const before = await readFile(file);
  harness.messageResponses.push(2);

  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);

  assert.equal(harness.messageBoxes[0].buttons.length, 3);
  assert.equal(await exists(value.roots.data), false);
  assert.equal(harness.paths.length, 0);
  assert.deepEqual(await readFile(file), before);
});

test("missing default data does not bypass pending storage maintenance", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t, { dataMissing: true }); resetHarness(value.anchor);
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(file, {
    version: 1,
    roots: value.roots,
    backups: [],
    pending: { id: randomUUID(), kind: "cache", language: "en" },
  });
  const before = await readFile(file);

  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);

  assert.equal(harness.messageBoxes.length, 1);
  assert.equal(harness.messageBoxes[0].type, "error");
  assert.equal(await exists(value.roots.data), false);
  assert.deepEqual(await readFile(file), before);
});

test("cold migration copies real data, verifies hashes, preserves secret permissions and reports stages", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  const payload = Buffer.from(Array.from({ length: 8192 }, (_, index) => index % 251));
  await put(join(value.roots.data, "sessions/chat.jsonl"), payload);
  await put(join(value.roots.data, "secrets.json"), "encrypted-test-secret", 0o600);
  await chmod(value.roots.data, 0o700);
  await put(join(value.roots.browser, "Local Storage/leveldb/test.ldb"), "browser state");
  await put(join(value.roots.browser, storage.STORAGE_PREFERENCE_FILE), "bootstrap pointer");
  for (const name of installLockNames) await put(join(value.roots.browser, name), "installation lock");
  await put(join(value.anchor, storage.PORTABLE_JOURNALS, "local.json"));
  await put(join(value.roots.data, storage.PORTABLE_ORIGIN), "local identity");
  await put(join(value.roots.data, "nested", storage.PORTABLE_ORIGIN), "user file");
  const events = []; const relocations = [];
  const next = await migrate(value, { progress: (event) => events.push(event), relocate: async (...roots) => relocations.push(roots) });
  assert.equal(await exists(join(next.data, storage.PORTABLE_ORIGIN)), false);
  assert.equal(await readFile(join(next.data, "nested", storage.PORTABLE_ORIGIN), "utf8"), "user file");
  assert.equal(hash(await readFile(join(next.data, "sessions/chat.jsonl"))), hash(payload));
  // Node's Windows stat mode describes the read-only attribute, not the file ACL.
  if (process.platform !== "win32") {
    assert.equal((await lstat(join(next.data, "secrets.json"))).mode & 0o777, 0o600);
    assert.equal((await lstat(next.data)).mode & 0o777, 0o700);
  }
  assert.equal(await readFile(join(next.browser, "Local Storage/leveldb/test.ldb"), "utf8"), "browser state");
  assert.equal(await exists(join(next.browser, storage.STORAGE_PREFERENCE_FILE)), false);
  for (const name of installLockNames) assert.equal(await exists(join(next.browser, name)), false);
  assert.equal(await exists(join(next.browser, storage.PORTABLE_JOURNALS)), false);
  assert.equal(await readFile(join(value.roots.data, "sessions/chat.jsonl")).then(hash), hash(payload));
  assert.deepEqual(relocations, [[value.roots.data, next.data]]);
  assert.deepEqual([...new Set(events.map((event) => event.stage))], ["scanning", "copying", "verifying", "relocating", "complete"]);
  assert.equal(events.at(-1).completedBytes, events.at(-1).totalBytes);
  assert.equal(events.at(-1).completedFiles, events.at(-1).totalFiles);
});

test("migration detects changed copy content before relocating persistent paths", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); await put(join(value.roots.data, "secrets.json"), "original");
  let corrupted = false; let relocated = false;
  await assert.rejects(migrate(value, { progress: (event) => {
    if (event.stage === "verifying" && !corrupted) {
      corrupted = true;
      // Synchronous corruption provides an explicit verification boundary without sleeps.
      createRequire(import.meta.url)("node:fs").writeFileSync(join(value.target, "data/secrets.json"), "corrupt");
    }
  }, relocate: async () => { relocated = true; } }), /changed|verification/);
  assert.equal(relocated, false);
  assert.equal(await readFile(join(value.roots.data, "secrets.json"), "utf8"), "original");
});

test("migration relocates internal absolute links and preserves external links", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); await put(join(value.roots.data, "sessions/current"), "session");
  await put(join(value.root, "outside"), "outside");
  await symlink(join(value.roots.data, "sessions/current"), join(value.roots.data, "absolute-link"));
  await symlink(join(value.root, "outside"), join(value.roots.data, "external-link"));
  const next = await migrate(value);
  assert.equal(await readlink(join(next.data, "absolute-link")), join(next.data, "sessions/current"));
  assert.equal(await readlink(join(next.data, "external-link")), join(value.root, "outside"));
});

test("relative links spanning data and browser roots retain their target after relocation", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  await put(join(value.roots.browser, "Local Storage/profile"), "linked browser data");
  await symlink(relative(value.roots.data, join(value.roots.browser, "Local Storage/profile")), join(value.roots.data, "browser-link"));
  const next = await migrate(value);
  assert.equal(await realpath(join(next.data, "browser-link")), join(next.browser, "Local Storage/profile"));
});

test("migration preserves external relative links and read-only files", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  const external = await put(join(value.root, "external-document"), "outside");
  await symlink(relative(value.roots.data, external), join(value.roots.data, "external-relative"));
  await put(join(value.roots.data, "plugins/installed/read-only.js"), "plugin source", 0o444);
  const next = await migrate(value);
  assert.equal(await realpath(join(next.data, "external-relative")), external);
  assert.equal((await lstat(join(next.data, "plugins/installed/read-only.js"))).mode & 0o777, 0o444);
  assert.equal(await readFile(join(next.data, "plugins/installed/read-only.js"), "utf8"), "plugin source");
});

test("migration re-reads and rejects a tampered read-only copy before relocating paths", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  await put(join(value.roots.data, "plugins/installed/read-only.js"), "plugin source", 0o444);
  const fs = createRequire(import.meta.url)("node:fs");
  let corrupted = false; let relocated = false;
  await assert.rejects(migrate(value, { progress: (event) => {
    if (event.stage !== "verifying" || corrupted) return;
    corrupted = true;
    // Verification has to compare real bytes: a read-only copy that was tampered
    // with after being written must still be detected, so the mode can never
    // stand in for the content check.
    const copy = join(value.target, "data/plugins/installed/read-only.js");
    fs.chmodSync(copy, 0o600);
    fs.writeFileSync(copy, "tampered after the copy");
    fs.chmodSync(copy, 0o444);
  }, relocate: async () => { relocated = true; } }), /changed|verification/);
  assert.equal(relocated, false);
  assert.equal(await readFile(join(value.roots.data, "plugins/installed/read-only.js"), "utf8"), "plugin source");
  assert.equal((await lstat(join(value.target, "data/plugins/installed/read-only.js"))).mode & 0o777, 0o444);
});

test("interrupted migration retries only the same claimed job and preserves the original", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); const id = randomUUID();
  await put(join(value.roots.data, "sessions/current"), "source session");
  await assert.rejects(migrate(value, { id, relocate: async () => { throw new Error("interrupted relocation"); } }), /interrupted/);
  await assert.rejects(migrate(value), /unrelated data|empty/);
  const next = await migrate(value, { id });
  assert.equal(await readFile(join(next.data, "sessions/current"), "utf8"), "source session");
  assert.equal(await readFile(join(value.roots.data, "sessions/current"), "utf8"), "source session");
});

test("target validation rejects nonempty, overlapping and symbolic-link directories", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  await put(join(value.target, "unrelated"));
  await assert.rejects(storage.validateTarget(value.target, value.roots, value.anchor), /empty/);
  const nested = join(value.roots.data, "nested"); await mkdir(nested);
  await assert.rejects(storage.validateTarget(nested, value.roots, value.anchor), /separate/);
  await assert.rejects(storage.validateTarget(value.root, value.roots, value.anchor), /separate/);
  const alias = join(value.root, "alias"); await symlink(value.target, alias);
  await assert.rejects(storage.validateTarget(alias, value.roots, value.anchor), /symbolic link/);
  assert.equal(await readFile(join(value.target, "unrelated"), "utf8"), "preserve this data");
});

test("migration supports a clean installation whose data root does not yet exist", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t, { dataMissing: true });
  const next = await migrate(value);
  assert.equal((await lstat(next.data)).isDirectory(), true);
});

test("migration copies a symbolic-link source root without keeping the old root active", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  await put(join(value.roots.data, "sessions/current"), "source conversation");
  const alias = join(value.root, "data-alias");
  await symlink(value.roots.data, alias);
  value.roots = { ...value.roots, data: alias };
  const next = await migrate(value);
  assert.equal((await lstat(next.data)).isDirectory(), true);
  assert.equal((await lstat(next.data)).isSymbolicLink(), false);
  assert.equal(await readFile(join(next.data, "sessions/current"), "utf8"), "source conversation");
});

test("cache cleanup removes disposable caches while preserving sessions, secrets, plugin data and browser state", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  const caches = ["cache/thumbnails", "plugins/cache/download/pkg", "plugins/cache/backup/pkg", "openable-attachments/extracted"];
  const browserCaches = ["Cache/response", "Code Cache/script", "GPUCache/shader", "Partitions/plugin-1/Cache/response"];
  const protectedData = ["scratch/session/work.md", "sessions/current.jsonl", "secrets.json", "plugins/data/plugin-1/settings.json"];
  const protectedBrowser = ["Local Storage/leveldb/session.ldb", "Partitions/plugin-1/Local Storage/leveldb/config.ldb", "Cookies"];
  for (const path of caches) await put(join(value.roots.data, path), "1234");
  for (const path of browserCaches) await put(join(value.roots.browser, path), "1234");
  for (const path of protectedData) await put(join(value.roots.data, path), "durable");
  for (const path of protectedBrowser) await put(join(value.roots.browser, path), "durable");
  assert.equal(await storage.cacheSize(value.roots), (caches.length + browserCaches.length) * 4);
  await storage.clearCaches(value.roots);
  for (const path of caches) assert.equal(await exists(join(value.roots.data, path)), false, path);
  for (const path of browserCaches) assert.equal(await exists(join(value.roots.browser, path)), false, path);
  for (const path of protectedData) assert.equal(await readFile(join(value.roots.data, path), "utf8"), "durable", path);
  for (const path of protectedBrowser) assert.equal(await readFile(join(value.roots.browser, path), "utf8"), "durable", path);
  assert.equal(await storage.cacheSize(value.roots), 0);
});

test("cache size ignores non-directory entries inside the partitions directory", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  await put(join(value.roots.browser, "Partitions/plugin-1/Cache/response"), "1234");
  // Finder leaves .DS_Store files next to the partitions; treating one as a
  // partition makes cacheSize fail with ENOTDIR on `<name>/Cache` instead of
  // ignoring it, which surfaces as the settings storage-path error.
  await put(join(value.roots.browser, "Partitions/.DS_Store"), "junk");
  assert.equal(await storage.cacheSize(value.roots), 4);
  await storage.clearCaches(value.roots);
  assert.equal(await readFile(join(value.roots.browser, "Partitions/.DS_Store"), "utf8"), "junk");
});

test("cache cleanup does not follow plugin, partition or leaf cache links outside storage", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); const external = join(value.root, "external");
  await put(join(external, "cache/download/pkg"), "external");
  await put(join(external, "Cache/response"), "external");
  await symlink(external, join(value.roots.data, "plugins"));
  await symlink(join(external, "Cache"), join(value.roots.data, "cache"));
  await mkdir(join(value.roots.browser, "Partitions"));
  await symlink(external, join(value.roots.browser, "Partitions/plugin-link"));
  assert.equal(await storage.cacheSize(value.roots), 0);
  await storage.clearCaches(value.roots);
  assert.equal(await readFile(join(external, "cache/download/pkg"), "utf8"), "external");
  assert.equal(await readFile(join(external, "Cache/response"), "utf8"), "external");
});

test("cache cleanup rejects intermediate links into durable data even inside the same storage root", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  await put(join(value.roots.data, "sessions/download/current.jsonl"), "durable conversation");
  await mkdir(join(value.roots.data, "plugins"));
  await symlink(join(value.roots.data, "sessions"), join(value.roots.data, "plugins/cache"));
  await storage.clearCaches(value.roots);
  assert.equal(await readFile(join(value.roots.data, "sessions/download/current.jsonl"), "utf8"), "durable conversation");
  assert.equal(await storage.cacheSize(value.roots), 0);
});

test("cache cleanup refuses a leaf cache link that redirects to durable data in the same profile", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  await put(join(value.roots.data, "sessions/download/current.jsonl"), "durable conversation");
  await symlink(join(value.roots.data, "sessions"), join(value.roots.data, "cache"));
  assert.equal(await storage.cacheSize(value.roots), 0);
  await storage.clearCaches(value.roots);
  assert.equal(await readFile(join(value.roots.data, "sessions/download/current.jsonl"), "utf8"), "durable conversation");
  assert.equal((await lstat(join(value.roots.data, "cache"))).isSymbolicLink(), true);
});

test("backup removal protects active storage and the installation bootstrap anchor", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); const active = { data: join(value.target, "data"), browser: join(value.target, "browser") };
  await Promise.all([mkdir(active.data), mkdir(active.browser)]);
  await put(join(active.data, "session"), "active");
  await put(join(value.roots.data, "old-session"), "old");
  await put(join(value.anchor, storage.STORAGE_PREFERENCE_FILE), "pointer");
  for (const name of installLockNames) await put(join(value.anchor, name), "lock");
  const journal = await put(join(value.anchor, storage.PORTABLE_JOURNALS, "local.json"));
  await put(join(value.anchor, "Local Storage/old"), "old browser");
  await assert.rejects(storage.removeBackups([active], active, value.anchor), /active storage/);
  await storage.removeBackups([value.roots], active, value.anchor);
  assert.equal(await exists(value.roots.data), false);
  assert.equal(await readFile(join(value.anchor, storage.STORAGE_PREFERENCE_FILE), "utf8"), "pointer");
  for (const name of installLockNames) assert.equal(await readFile(join(value.anchor, name), "utf8"), "lock");
  assert.equal(await exists(journal), true);
  assert.equal(await exists(join(value.anchor, "Local Storage/old")), false);
  assert.equal(await readFile(join(active.data, "session"), "utf8"), "active");
});

test("backup deletion canonicalizes active roots before checking overlaps", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  const alias = join(value.root, "active-data-alias");
  await put(join(value.roots.data, "sessions/current"), "active conversation");
  await symlink(value.roots.data, alias);
  const active = { data: alias, browser: value.target };
  await assert.rejects(storage.removeBackups([{ data: value.roots.data, browser: value.roots.browser }], active, value.anchor), /active storage/);
  assert.equal(await readFile(join(alias, "sessions/current"), "utf8"), "active conversation");
});

test("backup cleanup validates all roots before deleting any backup", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t);
  await put(join(value.roots.data, "sessions/backup"), "preserve backup");
  await put(join(value.target, "active/current"), "active");
  const active = { data: join(value.target, "active"), browser: value.roots.browser };
  await assert.rejects(storage.removeBackups([{ data: value.roots.data, browser: active.browser }], active, value.anchor), /active storage/);
  assert.equal(await readFile(join(value.roots.data, "sessions/backup"), "utf8"), "preserve backup");
});

test("storage preferences round-trip pending work atomically and reject malformed pointers", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  assert.deepEqual(storage.readStoragePreferences(file, value.roots), { version: 1, roots: value.roots, backups: [] });
  const preferences = { version: 1, roots: value.roots, backups: [], pending: { id: randomUUID(), kind: "migrate", target: value.target, language: "en" } };
  storage.writeStoragePreferences(file, preferences);
  assert.deepEqual(storage.readStoragePreferences(file, value.roots), preferences);
  if (process.platform !== "win32") assert.equal((await lstat(file)).mode & 0o777, 0o600);
  await writeFile(file, JSON.stringify({ ...preferences, roots: { data: "relative", browser: value.anchor } }));
  assert.throws(() => storage.readStoragePreferences(file, value.roots), /Invalid storage preferences/);
});

test("setting the path schedules a cold restart, migration switches the pointer only after verification", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); resetHarness(value.anchor);
  await put(join(value.roots.data, "sessions/current"), "conversation");
  await storage.prepareStorage(value.roots.data, false);
  const invoke = registerHandlers(); harness.selection = value.target;
  assert.equal(await invoke("storageChoose"), value.target);
  await invoke("storageMigrate", { path: value.target, language: "en" });
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  const pending = storage.readStoragePreferences(file, value.roots);
  assert.deepEqual(pending.roots, value.roots);
  assert.equal(pending.pending.target, value.target);
  assert.equal(harness.restarts, 1);
  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);
  const complete = storage.readStoragePreferences(file, value.roots);
  assert.deepEqual(complete.roots, { data: join(value.target, "data"), browser: join(value.target, "browser") });
  assert.deepEqual(complete.backups, [value.roots]);
  assert.equal(complete.pending, undefined);
  assert.equal(await readFile(join(complete.roots.data, "sessions/current"), "utf8"), "conversation");
  assert.equal(harness.windows[0].options.webPreferences.partition.startsWith("persist:"), false);
  assert.equal(harness.windows[0].options.webPreferences.nodeIntegration, false);
  assert.ok(harness.windows[0].scripts.some((script) => script.includes(storage.catalogs.en.settings.storage.stages.relocating)));
});

test("pending maintenance redirects Chromium away from the profile being copied", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); resetHarness(value.anchor);
  const leveldb = join(value.roots.browser, "Local Storage/leveldb/LOG");
  await put(leveldb, "leveldb log");
  const id = randomUUID();
  storage.writeStoragePreferences(join(value.anchor, storage.STORAGE_PREFERENCE_FILE), {
    version: 1, roots: value.roots, backups: [],
    pending: { id, kind: "migrate", target: value.target, language: "en" },
  });
  // The maintenance window is created at readiness. Chromium initializes its
  // default session there, so the profile must already point elsewhere.
  const ready = harness.app.whenReady;
  t.after(() => { harness.app.whenReady = ready; });
  harness.app.whenReady = async () => {
    const redirected = harness.paths.some(([name, path]) => name === "sessionData" && path !== value.roots.browser && path !== value.anchor);
    if (!redirected) await writeFile(leveldb, "written by the maintenance window session");
  };
  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);
  assert.equal(await readFile(leveldb, "utf8"), "leveldb log");
  assert.deepEqual(harness.paths[0], ["sessionData", join(maintenanceTemp, `pi-desktop-storage-${id}`)]);
});

test("bootstrap refuses missing custom storage without silently creating an empty profile", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); resetHarness(value.anchor);
  const unavailable = { data: join(value.target, "disconnected-data"), browser: join(value.target, "disconnected-browser") };
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(file, { version: 1, roots: unavailable, backups: [] });
  const before = await readFile(file);
  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);
  assert.equal(harness.errors.length, 1);
  assert.match(harness.errors[0][0].detail, /unavailable/);
  assert.equal(harness.paths.length, 0);
  assert.equal(await exists(unavailable.data), false);
  assert.equal(await exists(unavailable.browser), false);
  assert.deepEqual(await readFile(file), before);
});

test("failed migration keeps the original pointer and lets the user retry the same destination", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); resetHarness(value.anchor);
  await put(join(value.roots.data, "sessions/current"), "conversation");
  await storage.prepareStorage(value.roots.data, false);
  harness.selection = value.target;
  let invoke = registerHandlers(); await invoke("storageChoose");
  await invoke("storageMigrate", { path: value.target, language: "en" });
  harness.hostError = new Error("interrupted host relocation");
  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  const failed = storage.readStoragePreferences(file, value.roots);
  assert.deepEqual(failed.roots, value.roots);
  assert.match(failed.lastError, /interrupted host relocation/);
  assert.equal(harness.errors.length, 1);
  harness.hostError = null;
  await storage.prepareStorage(value.roots.data, false);
  invoke = registerHandlers(); await invoke("storageChoose");
  await invoke("storageMigrate", { path: value.target, language: "en" });
  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);
  assert.equal(storage.readStoragePreferences(file, value.roots).roots.data, join(value.target, "data"));
});

test("IPC refuses untrusted senders, arbitrary paths, duplicate jobs and environment overrides", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); resetHarness(value.anchor);
  await storage.prepareStorage(value.roots.data, false);
  let invoke = registerHandlers();
  await assert.rejects(invoke("storageGet", undefined, "plugin"), /untrusted/);
  await assert.rejects(invoke("storageMigrate", { path: value.target, language: "en" }), /picker/);
  await invoke("storageClearCache", { language: "en" });
  await assert.rejects(invoke("storageClearCache", { language: "en" }), /pending/);
  await storage.prepareStorage(value.roots.data, true);
  invoke = registerHandlers();
  await assert.rejects(invoke("storageChoose"), /PI_DESKTOP_DATA_DIR/);
  await assert.rejects(invoke("storageClearCache", { language: "en" }), /PI_DESKTOP_DATA_DIR/);
});

test("settings cache and backup actions run cold maintenance without changing the active roots", { timeout: 60_000 }, async (t) => {
  const value = await fixture(t); resetHarness(value.anchor);
  const active = { data: join(value.target, "data"), browser: join(value.target, "browser") };
  await put(join(active.data, "cache/temporary"), "temporary");
  await put(join(active.data, "scratch/session/current.md"), "active conversation");
  await put(join(active.browser, "Local Storage/current"), "active browser state");
  await put(join(value.roots.data, "sessions/old"), "backup conversation");
  const file = join(value.anchor, storage.STORAGE_PREFERENCE_FILE);
  storage.writeStoragePreferences(file, { version: 1, roots: active, backups: [value.roots] });
  await storage.prepareStorage(value.roots.data, false);
  let invoke = registerHandlers();
  await invoke("storageClearCache", { language: "en" });
  assert.equal(await exists(join(active.data, "cache/temporary")), true);
  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);
  assert.equal(await exists(join(active.data, "cache/temporary")), false);
  let preferences = storage.readStoragePreferences(file, value.roots);
  assert.deepEqual(preferences.roots, active);
  assert.deepEqual(preferences.backups, [value.roots]);
  assert.equal(preferences.pending, undefined);
  await storage.prepareStorage(value.roots.data, false);
  invoke = registerHandlers();
  await invoke("storageRemoveBackup", { language: "en" });
  await assert.rejects(storage.prepareStorage(value.roots.data, false), (error) => error === exitSignal);
  preferences = storage.readStoragePreferences(file, value.roots);
  assert.deepEqual(preferences.roots, active);
  assert.deepEqual(preferences.backups, []);
  assert.equal(await exists(value.roots.data), false);
  assert.equal(await readFile(join(active.data, "scratch/session/current.md"), "utf8"), "active conversation");
  assert.equal(await readFile(join(active.browser, "Local Storage/current"), "utf8"), "active browser state");
  assert.equal(await exists(file), true);
});
