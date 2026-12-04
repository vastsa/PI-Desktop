import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { readSidebarBackup, writeSidebarBackup } from "../electron/main/sidebar-preferences.ts";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerSidebarPreferencesIpc } = await import("../electron/main/ipc/sidebar-preferences-ipc.ts");
const { IPC } = await import("@pi-desktop/shared");

function sidebarIpc(root, { getHost = () => null, waitForProjectUpdates = async () => {} } = {}) {
  const handlers = new Map();
  registerSidebarPreferencesIpc({ dataDir: root, getHost, waitForProjectUpdates, registrar: {
    handleWithEvent: (channel, handler) => handlers.set(channel, handler),
    assertMainWindowSender: event => { if (!event.trusted) throw new Error("Denied"); },
  } });
  const get = (event, includeRelocations) => handlers.get(IPC.invoke.sidebarPreferencesGet)(event, includeRelocations);
  const set = (event, value) => handlers.get(IPC.invoke.sidebarPreferencesSet)(event, value);
  const frame = { url: "file:///synthetic/index.html" };
  const trusted = { trusted: true, senderFrame: frame, sender: { mainFrame: frame, getURL: () => frame.url } };
  return { get, set, trusted };
}

test("sidebar IPC rejects untrusted callers before reading or writing the selected profile", async t => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-ipc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { get, set, trusted } = sidebarIpc(root);
  const value = { sessionMeta: {}, projectMeta: {}, sessionView: {}, openProjectPaths: ["/alpha"] };
  await assert.rejects(set({}, value), /Denied/);
  await assert.rejects(get({}), /Denied/);
  await assert.rejects(set({ ...trusted, senderFrame: { url: trusted.senderFrame.url } }, value), /top frame/);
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

test("sidebar recovery waits for the host update and acknowledges only a durable snapshot", async t => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-relocation-ipc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const before = { sessionMeta: {}, projectMeta: {}, sessionView: {}, openProjectPaths: ["/alpha"] };
  const after = { ...before, openProjectPaths: ["/beta"], projectRelocationSequence: 1 };
  writeSidebarBackup(root, before);

  const update = Promise.withResolvers();
  const receipt = { sequence: 1, sourcePath: "/alpha", projectPath: "/beta", name: "Beta" };
  let relocations = [];
  let ackAttempts = 0;
  const client = { call: async (method, params) => {
    if (method === "project.sidebarRelocations.list") return { relocations };
    assert.equal(method, "project.sidebarRelocations.ack");
    assert.deepEqual(readSidebarBackup(root), after);
    assert.equal(params.sequence, 1);
    if (++ackAttempts === 1) throw new Error("Host disconnected");
    relocations = [];
    return { ok: true };
  } };
  const getHost = () => client;
  const first = sidebarIpc(root, { getHost, waitForProjectUpdates: () => update.promise });
  const reading = first.get(first.trusted, true);
  await Promise.resolve();
  relocations = [receipt];
  update.resolve();
  assert.deepEqual(await reading, { preferences: before, relocations: [receipt] });
  await assert.rejects(first.set(first.trusted, { ...after, openProjectPaths: null }), /Invalid/);
  assert.equal(ackAttempts, 0);
  await assert.rejects(first.set(first.trusted, after), /Host disconnected/);

  const reloaded = sidebarIpc(root, { getHost });
  await assert.rejects(reloaded.set(reloaded.trusted, before), /predate/);
  assert.deepEqual(await reloaded.get(reloaded.trusted, true), { preferences: after, relocations: [receipt] });
  await reloaded.set(reloaded.trusted, after);
  assert.deepEqual(await reloaded.get(reloaded.trusted, true), { preferences: after, relocations: [] });
});
