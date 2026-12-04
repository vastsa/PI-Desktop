import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PersistenceOutbox } from "../electron/main/persistence-outbox.ts";

const queueFile = "session-message-outbox.json";
const archiveFile = "session-message-outbox.dead-letter.json";
const rejected = { key: "message:s:one", sessionId: "s", message: { id: "one", text: "original" } };
const healthy = { key: "message:t:two", sessionId: "t", message: { id: "two" } };
const updated = { ...rejected, message: { id: "one", text: "updated" } };
const silent = () => {};

async function seedQueue(t, entries = [rejected, healthy]) {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-quarantine-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, queueFile), JSON.stringify(entries));
  return dir;
}

const readEntries = async (dir, file) => JSON.parse(await readFile(join(dir, file), "utf8"));

async function retryFourTimes(dir, host, { logger = silent, ...options } = {}) {
  let now = 0;
  const outbox = new PersistenceOutbox(dir, logger, { ...options, now: () => now });
  for (let attempt = 0; attempt < 4; attempt++) {
    await outbox.flush(() => host);
    now += 60_000;
  }
  return outbox;
}

for (const boundary of ["before", "after"]) {
  test(`restart ${boundary} the archive rename recovers the rejected append exactly once`, async (t) => {
    const dir = await seedQueue(t);
    // Older archives have no transfer ID, even when the key and payload match.
    const previous = { ...rejected, quarantinedAt: "2026-01-01T00:00:00Z", reason: "earlier rejection" };
    await writeFile(join(dir, archiveFile), JSON.stringify([previous]));
    const moduleUrl = new URL("../electron/main/persistence-outbox.ts", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const [moduleUrl, dir, archivePath, boundary] = process.argv.slice(1);
      const rename = fs.rename;
      fs.rename = async (from, to) => {
        if (to === archivePath && boundary === "before") process.exit(77);
        await rename(from, to);
        if (to === archivePath && boundary === "after") process.exit(77);
      };
      syncBuiltinESMExports();
      const { PersistenceOutbox } = await import(moduleUrl);
      let now = 0;
      const outbox = new PersistenceOutbox(dir, () => {}, { now: () => now });
      const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
      for (let attempt = 0; attempt < 5; attempt++) {
        await outbox.flush(() => host);
        now += 60_000;
      }
    `, moduleUrl, dir, join(dir, archiveFile), boundary], { encoding: "utf8", timeout: 10_000 });
    assert.equal(child.status, 77, child.stderr || "the child must reach the archive rename");

    if (boundary === "after") await mkdir(join(dir, `${archiveFile}.tmp`));
    const recovered = new PersistenceOutbox(dir, silent);
    await recovered.enqueue(updated, () => null);
    await recovered.flush(() => null);
    const archive = await readEntries(dir, archiveFile);
    assert.equal(archive.length, 2, "only the interrupted transfer is added to the legacy archive");
    assert.deepEqual(archive[0], previous);
    assert.deepEqual(archive[1].message, rejected.message);
    assert.match(archive[1].reason, /host busy/);

    const delivered = [];
    const host = { isAvailable: () => true, call: async (_method, { message }) => delivered.push(message) };
    await new PersistenceOutbox(dir, silent).flush(() => host);
    assert.deepEqual(delivered, [healthy.message, updated.message]);
    assert.deepEqual(await readEntries(dir, queueFile), []);
    assert.deepEqual(await readEntries(dir, archiveFile), archive);
  });
}

test("an archive write failure keeps the append recoverable after restart", async (t) => {
  const dir = await seedQueue(t);
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host);
  const blocked = join(dir, `${archiveFile}.tmp`);
  await mkdir(blocked);
  await assert.rejects(outbox.flush(() => host), { path: blocked });
  await rmdir(blocked);

  const recovered = new PersistenceOutbox(dir, silent);
  await recovered.flush(() => null);
  const archive = await readEntries(dir, archiveFile);
  assert.deepEqual(archive.map((entry) => entry.message), [rejected.message]);
  assert.match(archive[0].reason, /host busy/);
  assert.deepEqual(await readEntries(dir, queueFile), [healthy]);
});

test("a failed archive write cannot evict older recovery records if the rejected session is deleted", async (t) => {
  const dir = await seedQueue(t, [rejected]);
  const previous = { ...healthy, quarantinedAt: "2026-01-01T00:00:00Z", reason: "earlier rejection" };
  await writeFile(join(dir, archiveFile), JSON.stringify([previous]));
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host, { maxDeadLetters: 1 });
  const blocked = join(dir, `${archiveFile}.tmp`);
  await mkdir(blocked);
  await assert.rejects(outbox.flush(() => host), { path: blocked });
  await rmdir(blocked);

  await outbox.dropSession(rejected.sessionId);
  assert.deepEqual(await readEntries(dir, archiveFile), [previous]);
  assert.deepEqual(await readEntries(dir, queueFile), []);
});

test("a background archive failure is logged and a later flush finishes the transfer", { timeout: 5_000 }, async (t) => {
  const dir = await seedQueue(t, [rejected]);
  const failure = Promise.withResolvers();
  const logger = (level, message, data) => {
    if (level === "error" && message === "session persistence background flush failed") failure.resolve(data);
  };
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host, { logger });
  const blocked = join(dir, `${archiveFile}.tmp`);
  await mkdir(blocked);
  await outbox.enqueue(healthy, () => host);
  assert.ok((await failure.promise).includes(blocked));
  await rmdir(blocked);

  await outbox.flush(() => null);
  assert.deepEqual((await readEntries(dir, archiveFile)).map((entry) => entry.message), [rejected.message]);
  assert.deepEqual(await readEntries(dir, queueFile), [healthy]);
});

for (const deleteSession of [false, true]) {
  test(`the final refusal preserves a newer append${deleteSession ? " after session deletion" : ""}`, { timeout: 5_000 }, async (t) => {
    const dir = await seedQueue(t, [rejected]);
    await writeFile(join(dir, archiveFile), "[]");
    const started = Promise.withResolvers();
    const blocked = Promise.withResolvers();
    const delivered = [];
    let attempts = 0;
    const host = {
      isAvailable: () => true,
      call: async (_method, { message }) => {
        if (message.text !== "original") return delivered.push(message);
        if (++attempts === 5) {
          started.resolve();
          await blocked.promise;
        }
        throw new Error("host busy");
      },
    };
    const outbox = await retryFourTimes(dir, host);
    const flush = outbox.flush(() => host);
    await started.promise;
    try {
      if (deleteSession) await outbox.dropSession(rejected.sessionId);
      await outbox.enqueue(updated, () => host);
    } finally {
      blocked.resolve();
    }
    await flush;

    assert.deepEqual((await readEntries(dir, archiveFile)).map((entry) => entry.message), deleteSession ? [] : [rejected.message]);
    assert.deepEqual(delivered, [updated.message]);
    assert.deepEqual(await readEntries(dir, queueFile), []);
  });
}

test("invalid pending transfer metadata prevents recovery from overwriting the queue", async (t) => {
  const dir = await seedQueue(t, [{ ...rejected, pendingQuarantineId: "incomplete-transfer" }]);
  const outbox = new PersistenceOutbox(dir, silent);
  const host = { isAvailable: () => true, call: async () => assert.fail("an incomplete transfer must not be replayed") };
  await assert.rejects(outbox.flush(() => host), /invalid session persistence pending quarantine/i);
  assert.deepEqual(await readEntries(dir, queueFile), [{ ...rejected, pendingQuarantineId: "incomplete-transfer" }]);
});
