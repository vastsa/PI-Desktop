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

for (const boundary of ["before archive rename", "after archive rename", "before source handoff"]) {
  test(`restart ${boundary} recovers the rejected append exactly once`, async (t) => {
    const dir = await seedQueue(t);
    // Older archives have no transfer ID, even when the key and payload match.
    const previous = { ...rejected, quarantinedAt: "2026-01-01T00:00:00Z", reason: "earlier rejection" };
    await writeFile(join(dir, archiveFile), JSON.stringify([previous]));
    const moduleUrl = new URL("../electron/main/persistence-outbox.ts", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const [moduleUrl, dir, archivePath, queuePath, boundary] = process.argv.slice(1);
      const rename = fs.rename;
      let finalRefusal = false;
      fs.rename = async (from, to) => {
        if (to === queuePath && finalRefusal) process.exit(77);
        if (to === archivePath && boundary === "before archive rename") process.exit(77);
        await rename(from, to);
        if (to === archivePath && boundary === "after archive rename") process.exit(77);
      };
      syncBuiltinESMExports();
      const { PersistenceOutbox } = await import(moduleUrl);
      let now = 0;
      const outbox = new PersistenceOutbox(dir, () => {}, { now: () => now });
      let attempts = 0;
      const host = { isAvailable: () => true, call: async () => {
        if (boundary === "before source handoff" && ++attempts === 5) {
          await outbox.enqueue(${JSON.stringify(updated)}, () => host);
          finalRefusal = true;
        }
        throw new Error("host busy");
      } };
      for (let attempt = 0; attempt < 5; attempt++) {
        await outbox.flush(() => host);
        now += 60_000;
      }
    `, moduleUrl, dir, join(dir, archiveFile), join(dir, queueFile), boundary], { encoding: "utf8", timeout: 10_000 });
    assert.equal(child.status, 77, child.stderr || "the child must reach the interrupted handoff");

    if (boundary === "after archive rename") await mkdir(join(dir, `${archiveFile}.tmp`));
    const history = new Map();
    const host = {
      isAvailable: () => true,
      call: async (_method, { message }) => {
        // An ordinary message already indexed by the host is an idempotent acknowledgement.
        if (!history.has(message.id)) history.set(message.id, message);
      },
    };
    const recovered = new PersistenceOutbox(dir, silent);
    await recovered.enqueue(updated, () => null);
    await recovered.flush(() => null);
    await new PersistenceOutbox(dir, silent).flush(() => host);
    if (boundary === "before source handoff") {
      assert.deepEqual([...history.values()], [updated.message, healthy.message]);
    } else {
      assert.deepEqual([...history.values()], [healthy.message, updated.message]);
    }
    const archive = await readEntries(dir, archiveFile);
    assert.equal(archive.length, 2, "only the interrupted transfer is added to the legacy archive");
    assert.deepEqual(archive[0], previous);
    assert.deepEqual(archive[1].message, rejected.message);
    assert.match(archive[1].reason, /host busy/);

    assert.deepEqual(await readEntries(dir, queueFile), []);
  });
}

test("an archive write failure keeps the append recoverable after restart", async (t) => {
  const dir = await seedQueue(t);
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host);
  const blocked = join(dir, `${archiveFile}.tmp`);
  await mkdir(blocked);
  await outbox.flush(() => host);
  await rmdir(blocked);

  const recovered = new PersistenceOutbox(dir, silent);
  await recovered.flush(() => null);
  const archive = await readEntries(dir, archiveFile);
  assert.deepEqual(archive.map((entry) => entry.message), [rejected.message]);
  assert.match(archive[0].reason, /host busy/);
  assert.deepEqual(await readEntries(dir, queueFile), [healthy]);
});

test("a persistent archive write fault does not block unrelated appends after restart", async (t) => {
  const dir = await seedQueue(t);
  const rejecting = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, rejecting);
  const blocked = join(dir, `${archiveFile}.tmp`);
  await mkdir(blocked);
  await outbox.flush(() => rejecting);

  const recovered = new PersistenceOutbox(dir, silent);
  const delivered = [];
  const host = { isAvailable: () => true, call: async (_method, { message }) => delivered.push(message) };
  await recovered.flush(() => host);
  assert.deepEqual(delivered, [healthy.message]);

  await rmdir(blocked);
  await recovered.flush(() => null);
  assert.deepEqual((await readEntries(dir, archiveFile)).map((entry) => entry.message), [rejected.message]);
  assert.deepEqual(await readEntries(dir, queueFile), []);
});

test("a failed archive write cannot evict older recovery records if the rejected session is deleted", async (t) => {
  const dir = await seedQueue(t, [rejected]);
  const previous = { ...healthy, quarantinedAt: "2026-01-01T00:00:00Z", reason: "earlier rejection" };
  await writeFile(join(dir, archiveFile), JSON.stringify([previous]));
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host, { maxDeadLetters: 1 });
  const blocked = join(dir, `${archiveFile}.tmp`);
  await mkdir(blocked);
  await outbox.flush(() => host);
  await rmdir(blocked);

  await outbox.dropSession(rejected.sessionId);
  assert.deepEqual(await readEntries(dir, archiveFile), [previous]);
  assert.deepEqual(await readEntries(dir, queueFile), []);
});

test("a background archive failure is logged and a later flush finishes the transfer", { timeout: 5_000 }, async (t) => {
  const dir = await seedQueue(t, [rejected]);
  const failure = Promise.withResolvers();
  const logger = (level, message, data) => {
    if (level === "error" && message === "session persistence archive write failed; append retained") {
      failure.resolve(data);
    }
  };
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host, { logger });
  const blocked = join(dir, `${archiveFile}.tmp`);
  await mkdir(blocked);
  await outbox.enqueue(healthy, () => host);
  const diagnostic = await failure.promise;
  assert.equal(diagnostic.key, rejected.key);
  assert.ok(diagnostic.data.includes(blocked));
  await outbox.flush(() => null);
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

test("deleting a blocked transfer cannot archive another append already superseded in flight", { timeout: 5_000 }, async (t) => {
  const active = { ...healthy, message: { id: "two", text: "original" } };
  const next = { ...active, message: { id: "two", text: "updated" } };
  const dir = await seedQueue(t, [active, {
    ...rejected,
    pendingQuarantineId: "blocked-transfer",
    quarantinedAt: "2026-01-01T00:00:00Z",
    reason: "fixture refusal",
  }]);
  await writeFile(join(dir, archiveFile), "[]");
  const blockedArchive = join(dir, `${archiveFile}.tmp`);
  await mkdir(blockedArchive);
  const started = Promise.withResolvers();
  const blockedCall = Promise.withResolvers();
  const delivered = [];
  let attempts = 0;
  const host = {
    isAvailable: () => true,
    call: async (_method, { message }) => {
      if (message.text !== "original") return delivered.push(message);
      if (++attempts === 5) {
        started.resolve();
        await blockedCall.promise;
      }
      throw new Error("host busy");
    },
  };
  const outbox = await retryFourTimes(dir, host);
  const flush = outbox.flush(() => host);
  await started.promise;
  try {
    await outbox.enqueue(next, () => host);
    await outbox.dropSession(rejected.sessionId);
    await rmdir(blockedArchive);
  } finally {
    blockedCall.resolve();
  }
  await flush;

  assert.deepEqual(delivered, [next.message]);
  assert.deepEqual(await readEntries(dir, archiveFile), []);
  assert.deepEqual(await readEntries(dir, queueFile), []);
});

test("a full queue retains only one extra snapshot during an interrupted handoff", { timeout: 5_000 }, async (t) => {
  const backlog = Array.from({ length: 1023 }, (_, id) => ({
    ...healthy, key: `message:t:${id}`, message: { id: String(id) },
  }));
  const dir = await seedQueue(t, [rejected, ...backlog]);
  const started = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  let attempts = 0;
  const host = {
    isAvailable: () => attempts < 5,
    call: async () => {
      if (++attempts === 5) {
        started.resolve();
        await blocked.promise;
      }
      throw new Error("host busy");
    },
  };
  const outbox = await retryFourTimes(dir, host);
  await mkdir(join(dir, `${archiveFile}.tmp`));
  const flush = outbox.flush(() => host);
  await started.promise;
  const latest = { ...updated, message: { id: "one", text: "latest" } };
  try {
    await outbox.enqueue(updated, () => host);
    await outbox.enqueue(latest, () => host);
    const retained = await readEntries(dir, queueFile);
    assert.deepEqual(retained.slice(0, -1), [latest, ...backlog]);
    assert.deepEqual(retained.at(-1).message, rejected.message);
  } finally {
    blocked.resolve();
  }
  await flush;

  const retained = await readEntries(dir, queueFile);
  assert.deepEqual(retained.slice(0, -1), [latest, ...backlog]);
  assert.deepEqual(retained.at(-1).message, rejected.message);
});
