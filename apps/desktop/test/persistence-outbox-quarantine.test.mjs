import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeBinaryStorage } from "@pi-desktop/host-runtime";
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

function pauseQueueRenames(t, dir, count) {
  const pauses = Array.from({ length: count }, () => ({
    started: Promise.withResolvers(), released: Promise.withResolvers(),
  }));
  const rename = fs.rename;
  let index = 0;
  fs.rename = async (from, to) => {
    if (to === join(dir, queueFile) && index < pauses.length) {
      const { started, released } = pauses[index++];
      started.resolve();
      await released.promise;
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => {
    for (const { released } of pauses) released.resolve();
    fs.rename = rename;
    syncBuiltinESMExports();
  });
  return pauses;
}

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

test("recovering a pending archive preserves the tool result and its images", async (t) => {
  const data = "longImageData1234567890+/==";
  const result = {
    content: [{ type: "image", mimeType: "image/png", data }],
    images: [{ mimeType: "image/png", data }],
  };
  const message = { id: "one", role: "tool", content: JSON.stringify(result), toolResult: result };
  const dir = await seedQueue(t, [{ ...rejected, message }]);
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host);
  const blocked = join(dir, `${archiveFile}.tmp`);
  await mkdir(blocked);
  await outbox.flush(() => host);
  await rmdir(blocked);

  await new PersistenceOutbox(dir, silent).flush(() => null);
  const [archived] = await readEntries(dir, archiveFile);
  assert.deepEqual(decodeBinaryStorage(archived).message, message);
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

test("only the target session's unresolved refusal blocks a strict edit", async (t) => {
  const dir = await seedQueue(t, [rejected]);
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host);
  await mkdir(join(dir, `${archiveFile}.tmp`));
  await outbox.flush(() => host);

  await outbox.prepareSessionMutation(healthy.sessionId, () => null);
  await assert.rejects(outbox.prepareSessionMutation(rejected.sessionId, () => null), {
    errorCode: "HOST_UNAVAILABLE",
  });
});

test("an unreadable archive does not prevent restart or require a second restart after repair", async (t) => {
  const dir = await seedQueue(t);
  const rejecting = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, rejecting);
  const archivePath = join(dir, archiveFile);
  await mkdir(archivePath);
  await outbox.flush(() => rejecting);

  const delivered = [];
  const host = { isAvailable: () => true, call: async (_method, { message }) => delivered.push(message) };
  const recovered = new PersistenceOutbox(dir, silent);
  await recovered.flush(() => host);
  assert.deepEqual(delivered, [healthy.message]);

  await rmdir(archivePath);
  await recovered.flush(() => null);
  assert.deepEqual((await readEntries(dir, archiveFile)).map((entry) => entry.message), [rejected.message]);
});

test("two refusals cannot block healthy appends while the archive is unwritable", async (t) => {
  const second = { key: "message:other:second", sessionId: "other", message: { id: "second" } };
  const dir = await seedQueue(t, [rejected, second, healthy]);
  const blocked = join(dir, `${archiveFile}.tmp`);
  await mkdir(blocked);
  const delivered = [];
  const host = { isAvailable: () => true, call: async (_method, { message }) => {
    if (message.id !== healthy.message.id) throw new Error("host busy");
    delivered.push(message);
  } };
  let now = 0;
  const outbox = new PersistenceOutbox(dir, silent, { now: () => now });
  for (let pass = 0; pass < 10; pass++, now += 60_000) await outbox.flush(() => host);
  assert.deepEqual(delivered, [healthy.message]);

  await rmdir(blocked);
  await new PersistenceOutbox(dir, silent).flush(() => null);
  assert.deepEqual((await readEntries(dir, archiveFile)).map((entry) => entry.message), [rejected.message, second.message]);
  assert.deepEqual(await readEntries(dir, queueFile), []);
});

test("retrying a session deletion removes pending recovery from disk", async (t) => {
  const dir = await seedQueue(t, [rejected]);
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host);
  const blockedArchive = join(dir, `${archiveFile}.tmp`);
  const blockedQueue = join(dir, `${queueFile}.tmp`);
  await mkdir(blockedArchive);
  await outbox.flush(() => host);

  await mkdir(blockedQueue);
  await assert.rejects(outbox.dropSession(rejected.sessionId), { code: "EISDIR" });
  await rmdir(blockedQueue);
  await outbox.dropSession(rejected.sessionId);
  await rmdir(blockedArchive);
  await new PersistenceOutbox(dir, silent).flush(() => null);

  assert.deepEqual(await readEntries(dir, queueFile), []);
  await assert.rejects(readFile(join(dir, archiveFile)), { code: "ENOENT" });
});

test("a flush cannot replay a session while its queue deletion is committing", { timeout: 5_000 }, async (t) => {
  const dir = await seedQueue(t);
  const outbox = new PersistenceOutbox(dir, silent);
  await outbox.flush(() => null);
  const [{ started, released }] = pauseQueueRenames(t, dir, 1);
  const deleting = outbox.dropSession(rejected.sessionId);
  await started.promise;
  const delivered = [];
  const host = { isAvailable: () => true, call: async (_method, { message }) => delivered.push(message) };
  const flushing = outbox.flush(() => host);
  await new Promise((resolve) => setImmediate(resolve));
  released.resolve();
  await Promise.all([deleting, flushing]);
  assert.deepEqual(delivered, [healthy.message]);
});

test("a failed queue deletion is retried before sending more appends to the host", async (t) => {
  const dir = await seedQueue(t);
  const outbox = new PersistenceOutbox(dir, silent);
  const blocked = join(dir, `${queueFile}.tmp`);
  await mkdir(blocked);
  await assert.rejects(outbox.dropSession(rejected.sessionId), { code: "EISDIR" });
  await rmdir(blocked);

  const delivered = [];
  const host = { isAvailable: () => true, call: async (_method, { message }) => delivered.push(message) };
  await outbox.flush(() => host);
  assert.deepEqual(delivered, [healthy.message]);
  assert.deepEqual(await readEntries(dir, queueFile), []);
});

test("a failed transcript replacement keeps the old history eligible for delivery", async (t) => {
  const dir = await seedQueue(t);
  const outbox = new PersistenceOutbox(dir, silent);
  const blocked = join(dir, `${queueFile}.tmp`);
  await mkdir(blocked);
  await assert.rejects(outbox.prepareSessionReplacement(rejected.sessionId, () => null), { code: "EISDIR" });
  await rmdir(blocked);

  const delivered = [];
  const host = { isAvailable: () => true, call: async (_method, { message }) => delivered.push(message) };
  await outbox.flush(() => host);
  assert.deepEqual(delivered, [rejected.message, healthy.message]);
});

test("a pending recovery record is not a valid legacy append", async (t) => {
  const dir = await seedQueue(t, [rejected]);
  const host = { isAvailable: () => true, call: async () => { throw new Error("host busy"); } };
  const outbox = await retryFourTimes(dir, host);
  await mkdir(join(dir, `${archiveFile}.tmp`));
  await outbox.flush(() => host);

  const [pending] = await readEntries(dir, queueFile);
  // Older readers send payloads from top-level rows directly to the host.
  assert.ok(pending);
  assert.equal(Object.hasOwn(pending, "message") || Object.hasOwn(pending, "usage"), false);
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

test("deleting a queued transfer cannot evict another session's archived record", { timeout: 5_000 }, async (t) => {
  const dir = await seedQueue(t, [{ pendingQuarantine: {
    ...rejected, pendingQuarantineId: "pending-transfer", quarantinedAt: new Date(0).toISOString(), reason: "host busy",
  } }]);
  const previous = { ...healthy, quarantinedAt: new Date(0).toISOString(), reason: "previous refusal" };
  await writeFile(join(dir, archiveFile), JSON.stringify([previous]));
  const outbox = new PersistenceOutbox(dir, silent, { maxDeadLetters: 1 });
  const [source, enqueue] = pauseQueueRenames(t, dir, 2);
  const flush = outbox.flush(() => null);
  await source.started.promise;
  const unrelated = outbox.enqueue(healthy, () => null);
  await new Promise((resolve) => setImmediate(resolve));
  source.released.resolve();
  await enqueue.started.promise;
  const deleting = outbox.dropSession(rejected.sessionId);
  await new Promise((resolve) => setImmediate(resolve));
  enqueue.released.resolve();
  await Promise.all([unrelated, deleting, flush]);

  assert.deepEqual(await readEntries(dir, archiveFile), [previous]);
  assert.deepEqual(await readEntries(dir, queueFile), [healthy]);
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

for (const updateDuringCall of [false, true]) {
  test(`a same-key update ${updateDuringCall ? "during" : "after"} a failed strict drain replaces the old snapshot`, { timeout: 5_000 }, async (t) => {
    const dir = await seedQueue(t, [rejected]);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let attempts = 0;
    const refusing = {
      isAvailable: () => true,
      call: async () => {
        if (++attempts === 5) {
          started.resolve();
          await release.promise;
        }
        throw new Error("host busy");
      },
    };
    const outbox = await retryFourTimes(dir, refusing);
    const flush = outbox.flush(() => refusing);
    await started.promise;
    const mutation = assert.rejects(outbox.prepareSessionMutation(rejected.sessionId, () => refusing), {
      errorCode: "HOST_UNAVAILABLE",
    });
    try {
      if (updateDuringCall) await outbox.enqueue(updated, () => refusing);
    } finally {
      release.resolve();
    }
    await Promise.all([flush, mutation]);
    if (!updateDuringCall) await outbox.enqueue(updated, () => null);

    const history = new Map();
    const accepting = {
      isAvailable: () => true,
      call: async (_method, { message }) => {
        if (!history.has(message.id)) history.set(message.id, message);
      },
    };
    const dirAfterRestart = await seedQueue(t, await readEntries(dir, queueFile));
    await outbox.flush(() => accepting);
    assert.deepEqual([...history.values()], [updated.message]);
    await assert.rejects(readFile(join(dir, archiveFile)), { code: "ENOENT" });
    history.clear();
    await new PersistenceOutbox(dirAfterRestart, silent).flush(() => accepting);
    assert.deepEqual([...history.values()], [updated.message]);
    await assert.rejects(readFile(join(dirAfterRestart, archiveFile)), { code: "ENOENT" });
  });
}

test("invalid pending transfer metadata prevents recovery from overwriting the queue", async (t) => {
  const dir = await seedQueue(t, [{ ...rejected, pendingQuarantineId: "incomplete-transfer" }]);
  const outbox = new PersistenceOutbox(dir, silent);
  const host = { isAvailable: () => true, call: async () => assert.fail("an incomplete transfer must not be replayed") };
  await assert.rejects(outbox.flush(() => host), /invalid session persistence pending quarantine/i);
  assert.deepEqual(await readEntries(dir, queueFile), [{ ...rejected, pendingQuarantineId: "incomplete-transfer" }]);
});

test("deleting a blocked transfer does not discard another session's final refusal", { timeout: 5_000 }, async (t) => {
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
  await outbox.flush(() => null);
  assert.deepEqual((await readEntries(dir, archiveFile)).map((entry) => entry.message), [active.message]);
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
    assert.deepEqual(retained.at(-1).pendingQuarantine.message, rejected.message);
  } finally {
    blocked.resolve();
  }
  await flush;
  await assert.rejects(outbox.enqueue(healthy, () => null), /outbox is full/);

  const retained = await readEntries(dir, queueFile);
  assert.deepEqual(retained.slice(0, -1), [latest, ...backlog]);
  assert.deepEqual(retained.at(-1).pendingQuarantine.message, rejected.message);
});
