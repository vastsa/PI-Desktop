import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { readSidebarBackup, setSessionArchivedInSidebarBackup, writeSidebarBackup } from "../electron/main/sidebar-preferences.ts";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerSidebarPreferencesIpc } = await import("../electron/main/ipc/sidebar-preferences-ipc.ts");
const { createPluginSessionArchiveService } = await import("../electron/main/services/plugin-session-archive.ts");
const { createLanOrganization } = await import("../electron/main/lan-webui/organization.ts");
const { IPC } = await import("@pi-desktop/shared");

test("sidebar IPC rejects untrusted callers before reading or writing the selected profile", async t => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-ipc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const handlers = new Map();
  registerSidebarPreferencesIpc({ dataDir: root, registrar: {
    handleWithEvent: (channel, handler) => handlers.set(channel, handler),
    assertMainWindowSender: event => { if (!event.trusted) throw new Error("Denied"); },
  } });
  const get = event => handlers.get(IPC.invoke.sidebarPreferencesGet)(event);
  const set = (event, value) => handlers.get(IPC.invoke.sidebarPreferencesSet)(event, value);
  const value = { sessionMeta: {}, projectMeta: {}, sessionView: {}, openProjectPaths: ["/alpha"] };
  const frame = { url: "file:///synthetic/index.html" };
  const trusted = { trusted: true, senderFrame: frame, sender: { mainFrame: frame, getURL: () => frame.url } };
  await assert.rejects(set({}, value), /Denied/);
  await assert.rejects(get({}), /Denied/);
  await assert.rejects(set({ ...trusted, senderFrame: { url: frame.url } }, value), /top frame/);
  assert.equal(await get(trusted), null);
  await set(trusted, value);
  assert.deepEqual(await get(trusted), value);
});

test("sidebar layout survives a fresh renderer and a Main service reload in the selected data root", async t => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-backup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, "first"), second = join(root, "second");
  assert.equal(readSidebarBackup(first), null);
  const value = { sessionMeta: {}, projectMeta: {}, sessionView: {}, openProjectPaths: ["/synthetic/alpha"] };
  writeSidebarBackup(first, value);
  assert.deepEqual(readSidebarBackup(first), value);
  assert.equal(readSidebarBackup(second), null, "profiles must not share layouts");
  writeSidebarBackup(first, { ...value, openProjectPaths: [] });
  assert.deepEqual(readSidebarBackup(first).openProjectPaths, [], "an explicit close is durable");
  assert.throws(() => writeSidebarBackup(first, { openProjectPaths: "invalid" }), /Invalid/);
  assert.throws(() => writeSidebarBackup(first, { ...value, extra: "x".repeat(2 * 1024 * 1024) }), /size limit/);
  assert.deepEqual(readSidebarBackup(first).openProjectPaths, [], "rejected writes preserve the last good file");
});

test("unreadable and corrupt backups remain errors instead of permission to overwrite", async t => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-backup-error-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "sidebar-preferences.json");
  await writeFile(path, "{broken");
  assert.throws(() => readSidebarBackup(root), SyntaxError);
  assert.equal(await readFile(path, "utf8"), "{broken");
});

test("plugin archive changes are durable before renderer notification and preserve other sidebar metadata", async t => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = {
    openProjectPaths: ["/synthetic/alpha"],
    projectSort: "manual",
    projectMeta: { "/synthetic/alpha": { name: "Alpha", pinned: true } },
    sessionView: { sort: "updated", archived: false },
    sessionMeta: { s1: { title: "Keep this", pinned: true, archived: false } },
  };
  writeSidebarBackup(root, original);

  assert.equal(setSessionArchivedInSidebarBackup(root, "s1", true), true);
  const archived = readSidebarBackup(root);
  assert.equal(archived.sessionMeta.s1.archived, true);
  assert.equal(archived.sessionMeta.s1.title, "Keep this");
  assert.equal(archived.sessionMeta.s1.pinned, true);
  assert.deepEqual(archived.projectMeta, original.projectMeta);
  assert.deepEqual(archived.openProjectPaths, original.openProjectPaths);
  assert.equal(setSessionArchivedInSidebarBackup(root, "s1", true), false, "repeated writes are idempotent");

  assert.equal(setSessionArchivedInSidebarBackup(root, "s1", false), true);
  assert.equal(readSidebarBackup(root).sessionMeta.s1.archived, false);
});

test("plugin archive updates survive stale startup writes and restore auto-archive exemptions", async t => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-archive-startup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = {
    openProjectPaths: [], projectSort: "manual", projectMeta: {},
    sessionView: { sort: "updated", archived: false },
    sessionMeta: { old: { archived: true, autoArchived: true } },
  };
  writeSidebarBackup(root, original);

  assert.equal(setSessionArchivedInSidebarBackup(root, "old", false, "2025-01-01T00:00:00.000Z"), true);
  const restored = readSidebarBackup(root).sessionMeta.old;
  assert.equal(restored.archived, false);
  assert.equal(restored.autoArchived, undefined);
  assert.equal(restored.autoArchiveExemptThrough, Date.parse("2025-01-01T00:00:00.000Z"));

  // A renderer that read the backup before the plugin update must not put its stale snapshot back.
  writeSidebarBackup(root, original);
  assert.equal(readSidebarBackup(root).sessionMeta.old.archived, false);
  assert.equal(readSidebarBackup(root).sessionMeta.old.autoArchiveExemptThrough, Date.parse("2025-01-01T00:00:00.000Z"));

  // An ordinary unarchived session has no metadata and restoring it is a true no-op.
  assert.equal(setSessionArchivedInSidebarBackup(root, "new", false), false);
});

test("a later LAN archive action supersedes an older plugin override", async t => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-archive-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = {
    openProjectPaths: [], projectSort: "manual", projectMeta: {},
    sessionView: { sort: "updated", archived: false },
    sessionMeta: { s1: { archived: false, pinned: true } },
  };
  writeSidebarBackup(root, original);

  assert.equal(setSessionArchivedInSidebarBackup(root, "s1", true), true);
  const organization = createLanOrganization({ dataDir: root });
  organization.patch({ kind: "session", key: "s1", patch: { archived: false } });
  assert.equal(readSidebarBackup(root).sessionMeta.s1.archived, false);

  // The next renderer write may still contain its pre-plugin snapshot. The
  // pending LAN patch must win, while the older plugin override stays cleared.
  writeSidebarBackup(root, organization.overlay(original));
  const final = readSidebarBackup(root).sessionMeta.s1;
  assert.equal(final.archived, false);
  assert.equal(final.pinned, true);
});

test("plugin archive service persists before notifying, rejects missing sessions, and stays silent on write failure", async t => {
  const root = await mkdtemp(join(tmpdir(), "plugin-archive-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeSidebarBackup(root, {
    openProjectPaths: [], projectMeta: {}, projectSort: "manual",
    sessionView: { sort: "updated", archived: false },
    sessionMeta: { s1: { archived: true, autoArchived: true } },
  });
  const events = [];
  const service = createPluginSessionArchiveService({
    dataDir: root,
    getHost: () => ({ call: async (method, input) => {
      assert.equal(method, "session.get");
      assert.deepEqual(input, { id: "s1", messageLimit: 1 });
      return { session: { updatedAt: "2025-01-01T00:00:00.000Z" } };
    } }),
    sendToRenderer: (channel, payload) => {
      assert.equal(channel, IPC.event.sessionsChanged);
      assert.equal(readSidebarBackup(root).sessionMeta.s1.archived, false);
      assert.equal(readSidebarBackup(root).sessionMeta.s1.autoArchiveExemptThrough, Date.parse("2025-01-01T00:00:00.000Z"));
      events.push(payload);
    },
  });

  const result = await service("demo.plugin", { sessionId: "s1", archived: false });
  assert.deepEqual(result, { sessionId: "s1", archived: false, updated: true });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    reason: "plugin.session.setArchived", pluginId: "demo.plugin", sessionId: "s1", archived: false,
  });

  const missing = createPluginSessionArchiveService({
    dataDir: root,
    getHost: () => ({ call: async () => ({}) }),
    sendToRenderer: () => assert.fail("missing sessions must not notify"),
  });
  await assert.rejects(missing("demo.plugin", { sessionId: "missing", archived: true }), { code: "NOT_FOUND" });

  const blockedPath = join(root, "not-a-directory");
  await writeFile(blockedPath, "file");
  const persistenceFailure = createPluginSessionArchiveService({
    dataDir: blockedPath,
    getHost: () => ({ call: async () => ({ session: {} }) }),
    sendToRenderer: () => assert.fail("failed persistence must not notify"),
  });
  await assert.rejects(persistenceFailure("demo.plugin", { sessionId: "s2", archived: true }));
});
