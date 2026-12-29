import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PersistenceOutbox } from "../electron/main/persistence-outbox.ts";
import { readMainSource } from "./helpers/main-source.mjs";

const silent = () => undefined;

test("session delete drops the outbox for that session (D318)", async () => {
  const main = await readMainSource();
  assert.match(main, /await persistenceOutbox\.dropSession\(id\)/);
});

test("handshake drains the outbox before the renderer can hydrate (D327)", async () => {
  const main = await readMainSource();
  assert.match(main, /await persistenceOutbox\.flush\(\(\) => host\)/);
  assert.doesNotMatch(main, /void persistenceOutbox\.flush\(\(\) => host\)/);
  assert.match(main, /session\.recoverInflightMessages/);
});

test("message_end checkpoints the finished snapshot before settling (D327)", async () => {
  const main = await readMainSource();
  assert.match(
    main,
    /event\.type === "message_end"[\s\S]*inflightCheckpointer\.observe\([\s\S]*settleIf\(sessionId, finalId\)/,
  );
});

test("deleting a session drops its queued outbox entries (D318)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const outbox = new PersistenceOutbox(dir, silent);
  await outbox.enqueue(
    {
      key: "message:keep:a",
      sessionId: "keep",
      message: { id: "a" },
    },
    () => null,
  );
  await outbox.enqueue(
    {
      key: "message:gone:b",
      sessionId: "gone",
      message: { id: "b" },
    },
    () => null,
  );
  assert.equal(outbox.size(), 2);
  await outbox.dropSession("gone");
  assert.equal(outbox.size(), 1);
  const stored = JSON.parse(await readFile(join(dir, "session-message-outbox.json"), "utf8"));
  assert.deepEqual(
    stored.map((entry) => entry.sessionId),
    ["keep"],
  );
});

test("transcript replacement waits for an in-flight append before dropping the session queue", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-replace-"));
  const outbox = new PersistenceOutbox(dir, silent);
  let releaseAppend;
  let appendStarted;
  const started = new Promise((resolve) => { appendStarted = resolve; });
  const blockedAppend = new Promise((resolve) => { releaseAppend = resolve; });
  const host = mockHost(async () => {
    appendStarted();
    await blockedAppend;
  });

  await outbox.enqueue(
    {
      key: "message:replace-session:assistant-1",
      sessionId: "replace-session",
      message: { id: "assistant-1", role: "assistant", content: "obsolete" },
    },
    () => host,
  );
  await started;

  let replacementReady = false;
  const preparing = outbox
    .prepareSessionReplacement("replace-session", () => host)
    .then(() => { replacementReady = true; });
  await Promise.resolve();
  assert.equal(replacementReady, false, "replacement must wait for the active append");

  releaseAppend();
  await preparing;
  assert.equal(replacementReady, true);
  assert.equal(outbox.size(), 0);
});

function mockHost(handler) {
  return {
    isAvailable: () => true,
    call: async (method, params) => handler(method, params),
  };
}

test("duplicate message id does not stall later outbox entries (D444)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const logs = [];
  const outbox = new PersistenceOutbox(dir, (level, message, data) => {
    logs.push({ level, message, data });
  });
  const calls = [];
  const host = mockHost(async (_method, params) => {
    calls.push(params);
    if (params.message.id === "call_421522") {
      throw new Error("UNIQUE constraint failed: messages.id");
    }
  });
  const getHost = () => host;
  await outbox.enqueue(
    {
      key: "message:s1:call_421522",
      sessionId: "s1",
      message: { id: "call_421522" },
    },
    getHost,
  );
  await outbox.enqueue(
    {
      key: "message:s2:assistant-1",
      sessionId: "s2",
      message: { id: "assistant-1" },
    },
    getHost,
  );
  await outbox.flush(getHost);
  assert.equal(outbox.size(), 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].message.id, "assistant-1");
  assert.ok(
    logs.some((row) => row.message === "session persistence flush skipped duplicate message id"),
  );
});

test("a steering append without its inserted receipt is not acknowledged as persisted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const logs = [];
  const outbox = new PersistenceOutbox(dir, (level, message, data) => {
    logs.push({ level, message, data });
  });
  let calls = 0;
  const host = mockHost(async () => {
    calls += 1;
    return { insertedUserMessageId: null };
  });
  const getHost = () => host;
  await assert.rejects(
    outbox.enqueueAndConfirm(
      {
        key: "message:s1:steer-1",
        sessionId: "s1",
        message: { id: "steer-1", role: "user", steering: true },
      },
      getHost,
    ),
    /UNIQUE constraint failed: messages\.id/,
  );
  await outbox.flush(getHost);
  assert.equal(calls, 1);
  assert.equal(outbox.size(), 0);
  assert.ok(
    logs.some((row) => row.message === "session persistence steering append not confirmed"),
  );
});

test("a replayed steering duplicate wakes queue attachment reconciliation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-steering-replay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = {
    key: "message:s1:steer-1",
    sessionId: "s1",
    message: { id: "steer-1", role: "user", steering: true },
  };
  await new PersistenceOutbox(dir, silent).enqueue(entry, () => null);

  const settledSessions = [];
  const recovered = new PersistenceOutbox(dir, silent, {
    onSteeringAppendSettled: (sessionId) => settledSessions.push(sessionId),
  });
  const host = mockHost(async () => {
    throw new Error("UNIQUE constraint failed: messages.id");
  });

  assert.equal(await recovered.hasPendingAppend("s1", "steer-1"), true);
  await recovered.flush(() => host);

  assert.equal(recovered.size(), 0);
  assert.equal(await recovered.hasPendingAppend("s1", "steer-1"), false);
  assert.deepEqual(settledSessions, ["s1"]);
});

test("a full outbox rejects an entry instead of reporting it enqueued", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-full-"));
  const path = join(dir, "session-message-outbox.json");
  const entries = Array.from({ length: 1024 }, (_, index) => ({
    key: `message:s${index}:m${index}`,
    sessionId: `s${index}`,
    message: { id: `m${index}` },
  }));
  await writeFile(path, JSON.stringify(entries), "utf8");
  const logs = [];
  const outbox = new PersistenceOutbox(dir, (level, message, data) => {
    logs.push({ level, message, data });
  });

  await assert.rejects(
    outbox.enqueue(
      { key: "message:last:missing", sessionId: "last", message: { id: "missing" } },
      () => null,
    ),
    /outbox is full/i,
  );
  assert.equal(outbox.size(), 1024);
  assert.equal(JSON.parse(await readFile(path, "utf8")).length, 1024);
  assert.ok(
    logs.some(
      (entry) =>
        entry.message === "session persistence outbox is full" &&
        entry.data?.key === "message:last:missing",
    ),
  );
});

test("non-unique flush errors still pause the outbox", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const outbox = new PersistenceOutbox(dir, silent);
  const host = mockHost(async () => {
    throw new Error("session not found");
  });
  const getHost = () => host;
  await outbox.enqueue(
    { key: "message:s1:a", sessionId: "s1", message: { id: "a" } },
    getHost,
  );
  await outbox.enqueue(
    { key: "message:s2:b", sessionId: "s2", message: { id: "b" } },
    getHost,
  );
  await outbox.flush(getHost);
  assert.equal(outbox.size(), 2);
});


test("poisoned provenance message does not stall later outbox entries (D597)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const logs = [];
  const outbox = new PersistenceOutbox(dir, (level, message, data) => {
    logs.push({ level, message, data });
  });
  const calls = [];
  const host = mockHost(async (_method, params) => {
    calls.push(params);
    if (params.message.id === "steering-poison") {
      throw new Error("PERMISSION_DENIED: transcript input does not match its session delivery");
    }
  });
  const getHost = () => host;
  await outbox.enqueue(
    {
      key: "message:s1:steering-poison",
      sessionId: "s1",
      message: { id: "steering-poison", role: "user", steering: true },
    },
    getHost,
  );
  await outbox.enqueue(
    {
      key: "message:s2:assistant-1",
      sessionId: "s2",
      message: { id: "assistant-1", role: "assistant" },
    },
    getHost,
  );
  await outbox.flush(getHost);
  assert.equal(outbox.size(), 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].message.id, "assistant-1");
  assert.ok(
    logs.some((row) => row.message === "session persistence flush dropped poisoned message"),
  );
});

test("PLUGIN_PERMISSION_DENIED is not poison and still pauses the outbox (D597)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const outbox = new PersistenceOutbox(dir, silent);
  const host = mockHost(async () => {
    throw new Error("PLUGIN_PERMISSION_DENIED: missing grant for fs.write");
  });
  const getHost = () => host;
  await outbox.enqueue(
    { key: "message:s1:a", sessionId: "s1", message: { id: "a" } },
    getHost,
  );
  await outbox.enqueue(
    { key: "message:s2:b", sessionId: "s2", message: { id: "b" } },
    getHost,
  );
  await outbox.flush(getHost);
  assert.equal(outbox.size(), 2);
});


test("FOREIGN KEY constraint failed drops the orphaned entry and keeps draining (#996)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const logs = [];
  const outbox = new PersistenceOutbox(dir, (level, message, data) => {
    logs.push({ level, message, data });
  });
  const calls = [];
  const host = mockHost(async (_method, params) => {
    calls.push(params);
    if (params.message.id === "orphaned-child") {
      throw new Error("Error: FOREIGN KEY constraint failed");
    }
  });
  const getHost = () => host;
  await outbox.enqueue(
    {
      key: "message:s1:orphaned-child",
      sessionId: "s1",
      message: { id: "orphaned-child" },
    },
    getHost,
  );
  await outbox.enqueue(
    {
      key: "message:s2:healthy",
      sessionId: "s2",
      message: { id: "healthy" },
    },
    getHost,
  );
  await outbox.flush(getHost);
  assert.equal(outbox.size(), 0, "both entries should be drained");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].message.id, "healthy");
  assert.ok(
    logs.some((row) => row.message === "session persistence flush dropped orphaned message"),
  );
});

const DEAD_LETTER_FILE = "session-message-outbox.dead-letter.json";

/** Quarantine files are timestamped; collect whatever the loader produced. */
function quarantineFiles(dir, file) {
  return readdir(dir)
    .then((names) => names.filter((name) => name.startsWith(`${file}.corrupt`)).sort())
    .then((names) => names.map((name) => join(dir, name)));
}

test("a 0-byte outbox quarantines and boots with an empty queue instead of failing (#2272)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-zerobyte-"));
  const path = join(dir, "session-message-outbox.json");
  await writeFile(path, "");
  const logs = [];
  const outbox = new PersistenceOutbox(dir, (level, message, data) => logs.push({ level, message, data }));
  // Boot must not reject: enqueue works and the corrupt file is preserved.
  await outbox.enqueue({ key: "message:s:m", sessionId: "s", message: { id: "m" } }, () => null);
  assert.equal(outbox.size(), 1);
  const quarantines = await quarantineFiles(dir, "session-message-outbox.json");
  assert.equal(quarantines.length, 1, "exactly one timestamped quarantine file is created");
  assert.notEqual(quarantines[0], `${path}.corrupt`, "the quarantine name is not a reusable fixed path");
  assert.equal(await readFile(quarantines[0], "utf8"), "", "the raw corrupt file is kept for manual recovery");
  const after = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(after.map((entry) => entry.key), ["message:s:m"]);
  assert.ok(
    logs.some((row) => row.level === "warn" && /corrupt file quarantined/.test(row.message)),
    "quarantine is observable in the persistence log",
  );
});

test("a torn non-empty outbox also quarantines instead of failing the boot (#2272)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-torn-"));
  const path = join(dir, "session-message-outbox.json");
  await writeFile(path, '[{"key":"message:s:m","session');
  const outbox = new PersistenceOutbox(dir, () => undefined);
  await outbox.enqueue({ key: "message:s:new", sessionId: "s", message: { id: "new" } }, () => null);
  assert.equal(outbox.size(), 1);
  const [quarantined] = await quarantineFiles(dir, "session-message-outbox.json");
  assert.equal(await readFile(quarantined, "utf8"), '[{"key":"message:s:m","session');
});

test("a torn dead-letter file quarantines instead of failing the boot (#2272)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-dead-torn-"));
  const path = join(dir, DEAD_LETTER_FILE);
  await writeFile(path, "[");
  const outbox = new PersistenceOutbox(dir, () => undefined);
  await outbox.enqueue({ key: "message:s:m", sessionId: "s", message: { id: "m" } }, () => null);
  assert.equal(outbox.size(), 1);
  const [quarantined] = await quarantineFiles(dir, DEAD_LETTER_FILE);
  assert.equal(await readFile(quarantined, "utf8"), "[");
});

test("a second corruption does not overwrite the first outbox quarantine (#2284 review)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-twice-"));
  const path = join(dir, "session-message-outbox.json");
  const first = '{"torn":"payload-A';
  await writeFile(path, first);
  const boot1 = new PersistenceOutbox(dir, () => undefined);
  await boot1.loaded; // boot 1 quarantines payload A
  const second = '{"torn":"payload-B';
  await writeFile(path, second);
  const boot2 = new PersistenceOutbox(dir, () => undefined); // boot 2 quarantines payload B
  await boot2.enqueue({ key: "message:s:m", sessionId: "s", message: { id: "m" } }, () => null);
  const quarantines = await quarantineFiles(dir, "session-message-outbox.json");
  assert.equal(quarantines.length, 2, "each corruption gets its own quarantine file");
  const kept = await Promise.all(quarantines.map((file) => readFile(file, "utf8")));
  assert.ok(kept.includes(first), "the first corruption is not destroyed by the second");
  assert.ok(kept.includes(second), "the second corruption is quarantined too");
});

test("a second corruption does not overwrite the first dead-letter quarantine (#2284 review)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-dead-twice-"));
  const path = join(dir, DEAD_LETTER_FILE);
  const first = '[{"key":"message:s:a","quarantinedAt';
  await writeFile(path, first);
  const boot1 = new PersistenceOutbox(dir, () => undefined);
  await boot1.loaded; // boot 1 quarantines payload A
  const second = '[{"key":"message:s:b","quarantinedAt';
  await writeFile(path, second);
  const boot2 = new PersistenceOutbox(dir, () => undefined); // boot 2 quarantines payload B
  await boot2.enqueue({ key: "message:s:m", sessionId: "s", message: { id: "m" } }, () => null);
  const quarantines = await quarantineFiles(dir, DEAD_LETTER_FILE);
  assert.equal(quarantines.length, 2, "each corruption gets its own quarantine file");
  const kept = await Promise.all(quarantines.map((file) => readFile(file, "utf8")));
  assert.ok(kept.includes(first), "the first corruption is not destroyed by the second");
  assert.ok(kept.includes(second), "the second corruption is quarantined too");
});

test("a failed quarantine rename fails the boot instead of overwriting the corrupt bytes (#2284 review)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-eisdir-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "session-message-outbox.json");
  const raw = '[{"key":"message:s:m","session';
  await writeFile(path, raw);
  const moduleUrl = new URL("../electron/main/persistence-outbox.ts", import.meta.url).href;
  // Make the quarantine rename fail with EISDIR, like the maintainer's probe
  // that put a directory where the quarantine file should go.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const originalLink = fs.link;
    const path = ${JSON.stringify(path)};
    fs.link = async (from, to) => {
      if (String(to).includes(".corrupt")) {
        throw Object.assign(new Error("is a directory"), { code: "EISDIR" });
      }
      return originalLink(from, to);
    };
    syncBuiltinESMExports();
    const { PersistenceOutbox } = await import(${JSON.stringify(moduleUrl)});
    const outbox = new PersistenceOutbox(${JSON.stringify(dir)}, () => {});
    // The load must reject: an enqueue must never run against an empty queue
    // whose next persist would overwrite the un-backed-up corrupt bytes.
    await assert.rejects(
      outbox.enqueue({ key: "message:s:m", sessionId: "s", message: { id: "m" } }, () => null),
      SyntaxError,
    );
    assert.equal(await fs.readFile(path, "utf8"), ${JSON.stringify(raw)}, "the original corrupt bytes are intact");
    await assert.rejects(fs.readFile(path.replace(".json", ".json.corrupt"), "utf8"), { code: "ENOENT" });
  `], { encoding: "utf8", timeout: 10_000 });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});

/** Let every pending microtask settle before counting host calls. */
function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Drain with the retry backoff clock advanced past every window, returning the
 * number of appends still queued.
 */
async function drain(outbox, host, now, steps = 12) {
  for (let step = 0; step < steps && outbox.size() > 0; step += 1) {
    now.value += 60_000;
    await outbox.flush(() => host);
  }
  return outbox.size();
}

test("an unclassifiable head failure drains later entries instead of stalling them (#1560)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const now = { value: 0 };
  const logs = [];
  const outbox = new PersistenceOutbox(
    dir,
    (level, message, data) => {
      logs.push({ level, message, data });
    },
    { now: () => now.value },
  );
  const calls = [];
  const host = mockHost(async (_method, params) => {
    calls.push(params);
    if (params.message.id === "torn") {
      throw new Error("Error: stream did not contain valid UTF-8");
    }
  });
  await outbox.enqueue(
    { key: "message:s1:torn", sessionId: "s1", message: { id: "torn" } },
    () => host,
  );
  await outbox.enqueue(
    { key: "message:s2:healthy", sessionId: "s2", message: { id: "healthy" } },
    () => host,
  );
  assert.equal(outbox.size(), 2, "the bad head keeps its retry budget before quarantine");

  const remaining = await drain(outbox, host, now);
  assert.equal(remaining, 0, "the queue drains instead of blocking forever");
  assert.ok(
    calls.some((params) => params.message?.id === "healthy"),
    "a later entry reaches the host despite the bad head",
  );
  assert.ok(
    logs.some(
      (row) =>
        row.message === "session persistence flush quarantined entry" &&
        row.data?.key === "message:s1:torn",
    ),
    "quarantine is observable in the persistence log",
  );
  const dead = JSON.parse(await readFile(join(dir, DEAD_LETTER_FILE), "utf8"));
  assert.deepEqual(
    dead.map((entry) => entry.key),
    ["message:s1:torn"],
  );
  assert.equal(dead[0].sessionId, "s1");
  assert.match(dead[0].reason, /valid UTF-8/);
  assert.equal(dead[0].message.id, "torn", "the quarantined payload is kept verbatim");
  assert.equal(typeof dead[0].quarantinedAt, "string");
});

test("a failing head waits out its backoff before the host is called again (#1560)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const now = { value: 0 };
  const outbox = new PersistenceOutbox(dir, silent, {
    now: () => now.value,
    scheduleRetry: () => () => {},
  });
  const calls = [];
  const host = mockHost(async (_method, params) => {
    calls.push(params);
    throw new Error("host is busy");
  });
  const getHost = () => host;
  await outbox.enqueue({ key: "message:s1:a", sessionId: "s1", message: { id: "a" } }, getHost);
  await outbox.flush(getHost);
  await settle();
  const afterFirstFailure = calls.length;
  assert.ok(afterFirstFailure >= 1);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await outbox.flush(getHost);
  }
  await settle();
  assert.equal(calls.length, afterFirstFailure, "no retry inside the backoff window");

  now.value += 120_000;
  await outbox.flush(getHost);
  await settle();
  assert.equal(calls.length, afterFirstFailure + 1, "the head is retried once its backoff elapses");
  assert.equal(outbox.size(), 1, "an unclassified failure still pauses instead of dropping");
});

test("quarantined appends survive a restart without being replayed (#1560)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const now = { value: 0 };
  const logs = [];
  const log = (level, message, data) => {
    logs.push({ level, message, data });
  };
  const outbox = new PersistenceOutbox(dir, log, { now: () => now.value });
  const calls = [];
  const host = mockHost(async (_method, params) => {
    calls.push(params);
    if (params.message.id === "torn") {
      throw new Error("Error: stream did not contain valid UTF-8");
    }
  });
  await outbox.enqueue(
    { key: "message:s1:torn", sessionId: "s1", message: { id: "torn" } },
    () => host,
  );
  assert.equal(await drain(outbox, host, now), 0);

  const reopened = new PersistenceOutbox(dir, log, { now: () => now.value });
  assert.equal(reopened.size(), 0, "the dead letter is not queued again");
  assert.equal(
    JSON.parse(await readFile(join(dir, "session-message-outbox.json"), "utf8")).length,
    0,
  );
  const before = calls.length;
  const retained = await readFile(join(dir, DEAD_LETTER_FILE), "utf8");
  await reopened.flush(() => host);
  await reopened.prepareSessionMutation("s1", () => host);
  await reopened.flush(() => host);
  assert.equal(calls.length, before, "neither restart nor mutation preparation replays a dead letter");
  assert.equal(await readFile(join(dir, DEAD_LETTER_FILE), "utf8"), retained, "manual recovery retains the original payload");
  const dead = JSON.parse(retained);
  assert.deepEqual(
    dead.map((entry) => entry.key),
    ["message:s1:torn"],
  );
});

test("the dead-letter file keeps its newest appends at the cap (#1560)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const now = { value: 0 };
  const logs = [];
  const outbox = new PersistenceOutbox(
    dir,
    (level, message, data) => {
      logs.push({ level, message, data });
    },
    { now: () => now.value, maxDeadLetters: 2 },
  );
  const host = mockHost(async (_method, params) => {
    if (["m1", "m2", "m3"].includes(params.message.id)) {
      throw new Error("Error: stream did not contain valid UTF-8");
    }
  });
  for (const id of ["m1", "m2", "m3"]) {
    await outbox.enqueue({ key: `message:s1:${id}`, sessionId: "s1", message: { id } }, () => host);
    assert.equal(await drain(outbox, host, now), 0, `${id} is quarantined and the queue drains`);
  }
  const dead = JSON.parse(await readFile(join(dir, DEAD_LETTER_FILE), "utf8"));
  assert.deepEqual(
    dead.map((entry) => entry.key),
    ["message:s1:m2", "message:s1:m3"],
  );
  assert.ok(
    logs.some(
      (row) =>
        row.message === "session persistence outbox dead letter discarded" &&
        row.data?.key === "message:s1:m1",
    ),
    "a discarded dead letter is observable",
  );
});

test("deleting a session drops its quarantined appends too (#1560)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const now = { value: 0 };
  const outbox = new PersistenceOutbox(dir, silent, { now: () => now.value });
  const host = mockHost(async () => {
    throw new Error("Error: stream did not contain valid UTF-8");
  });
  await outbox.enqueue(
    { key: "message:gone:torn", sessionId: "gone", message: { id: "torn" } },
    () => host,
  );
  assert.equal(await drain(outbox, host, now), 0);
  await outbox.dropSession("gone");
  assert.deepEqual(JSON.parse(await readFile(join(dir, DEAD_LETTER_FILE), "utf8")), []);
});

test("a restarted host retries the paused head without waiting out the backoff (#1560)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  const now = { value: 0 };
  const outbox = new PersistenceOutbox(dir, silent, { now: () => now.value });
  const calls = [];
  const failing = mockHost(async (_method, params) => {
    calls.push(params.message.id);
    throw new Error("host is busy");
  });
  await outbox.enqueue({ key: "message:s1:a", sessionId: "s1", message: { id: "a" } }, () => failing);
  await outbox.flush(() => failing);
  await settle();
  const paused = calls.length;
  assert.ok(paused >= 1, "the head was attempted against the failing generation");

  await outbox.flush(() => failing);
  assert.equal(calls.length, paused, "the same generation waits out the backoff");

  const restarted = mockHost(async (_method, params) => {
    calls.push(params.message.id);
  });
  await outbox.flush(() => restarted);
  assert.equal(outbox.size(), 0, "a fresh host generation drains the paused head at once");
  assert.equal(calls.length, paused + 1);
});

test("tool images persist once while flush restores all four business copies (#1868)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-images-"));
  const data = "AAABBBcccDDDeeeFFF0123456789+/==";
  const result = { content: [{ type: "image", mimeType: "image/png", data }], details: { images: [{ mimeType: "image/png", data, extra: "kept" }] } };
  const message = { id: "image", role: "tool", content: JSON.stringify(result, null, 2), toolResult: result, metadata: { unknown: [1, "unchanged"] } };
  const entry = { key: "message:s:image", sessionId: "s", message };
  await new PersistenceOutbox(dir, silent).enqueue(entry, () => null);
  const raw = await readFile(join(dir, "session-message-outbox.json"), "utf8");
  assert.equal(raw.split(data).length - 1, 1, "disk must retain only one image data string");
  const calls = [];
  const reloaded = new PersistenceOutbox(dir, silent);
  await reloaded.flush(() => mockHost(async (method, params) => { calls.push({ method, params }); }));
  assert.deepEqual(calls, [{ method: "session.appendMessage", params: { sessionId: "s", message, turnId: undefined } }]);
});

test("ID mutation refuses an undrained target session and retains every queued entry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-mutation-"));
  const outbox = new PersistenceOutbox(dir, silent);
  await outbox.enqueue({ key: "message:s:a", sessionId: "s", message: { id: "a" } }, () => null);
  await assert.rejects(outbox.prepareSessionMutation("s", () => null), (error) => error.errorCode === "HOST_UNAVAILABLE");
  assert.equal(outbox.size(), 1);
  await outbox.prepareSessionMutation("other", () => null);
  assert.equal(outbox.size(), 1);
  await outbox.prepareSessionMutation("s", () => mockHost(async () => undefined));
  assert.equal(outbox.size(), 0);
});

test("legacy array messages and usage retain unknown fields after reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-legacy-"));
  const entries = [
    { key: "message:s:m", sessionId: "s", message: { id: "m", unknown: { nested: ["literal", 42] } }, unknown: "entry" },
    { key: "usage:s:t", sessionId: "s", turnId: "t", usage: { tokens: 17, details: { arbitrary: [1, 2] } } },
  ];
  await writeFile(join(dir, "session-message-outbox.json"), JSON.stringify(entries));
  const calls = [];
  await new PersistenceOutbox(dir, silent).flush(() => mockHost(async (method, params) => { calls.push({ method, params }); }));
  assert.deepEqual(calls, [
    { method: "session.appendMessage", params: { sessionId: "s", message: entries[0].message, turnId: undefined } },
    { method: "session.recordUsage", params: { sessionId: "s", usage: entries[1].usage, turnId: "t" } },
  ]);
});

test("image dead letters persist once and remain exact after reload and a later quarantine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-dead-images-"));
  const now = { value: 0 };
  const data = "longImageData1234567890+/==";
  const result = { content: [{ type: "image", mimeType: "image/png", data }], images: [{ mimeType: "image/png", data }] };
  const message = { id: "image", content: JSON.stringify(result), toolResult: result, extra: { unknown: true } };
  const outbox = new PersistenceOutbox(dir, silent, { now: () => now.value });
  const rejecting = mockHost(async () => { throw new Error("unclassified failure"); });
  await outbox.enqueue({ key: "message:s:image", sessionId: "s", message }, () => rejecting);
  assert.equal(await drain(outbox, rejecting, now), 0);
  const path = join(dir, DEAD_LETTER_FILE);
  const first = await readFile(path, "utf8");
  assert.equal(first.split(data).length - 1, 1);
  const reloaded = new PersistenceOutbox(dir, silent, { now: () => now.value });
  await reloaded.enqueue({ key: "message:other:m", sessionId: "other", message: { id: "m" } }, () => rejecting);
  assert.equal(await drain(reloaded, rejecting, now), 0);
  const dead = JSON.parse(await readFile(path, "utf8"));
  assert.equal(dead.length, 2);
  // The public codec is also the recovery reader for manual dead-letter replay.
  const { decodeBinaryStorage } = await import("@pi-desktop/host-runtime");
  assert.deepEqual(decodeBinaryStorage(dead[0]).message, message);
  assert.equal(dead[1].message.id, "m");
});

test("corrupt encoded outbox entries reject recovery and preserve the disk file", async () => {
  for (const file of ["session-message-outbox.json", DEAD_LETTER_FILE]) {
    const dir = await mkdtemp(join(tmpdir(), "pi-outbox-corrupt-"));
    const path = join(dir, file);
    const raw = JSON.stringify([{ key: "message:s:m", sessionId: "s", message: { id: "m" }, binaryStorage: { version: 99, data: [], refs: [], texts: [] } }]);
    await writeFile(path, raw);
    const logs = [];
    const outbox = new PersistenceOutbox(dir, (_level, message) => logs.push(message));
    await assert.rejects(outbox.flush(() => null), /binary storage/i);
    await assert.rejects(outbox.enqueue({ key: "message:s:new", sessionId: "s", message: { id: "new" } }, () => null), /binary storage/i);
    assert.equal(await readFile(path, "utf8"), raw);
    assert.ok(logs.some((message) => /load failed/.test(message)));
  }
});

test("mutation waits for active append and refuses a backed-off target without dropping it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-mutation-flight-"));
  let release;
  let appendStarted;
  const started = new Promise((resolve) => { appendStarted = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const host = mockHost(async () => { appendStarted(); await blocked; throw new Error("host unavailable"); });
  const outbox = new PersistenceOutbox(dir, silent);
  await outbox.enqueue({ key: "message:s:m", sessionId: "s", message: { id: "m" } }, () => host);
  await started;
  let settled = false;
  const preparing = assert.rejects(outbox.prepareSessionMutation("s", () => host), (error) => error.errorCode === "HOST_UNAVAILABLE").then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  release();
  await preparing;
  assert.equal(outbox.size(), 1);
  await assert.rejects(outbox.prepareSessionMutation("s", () => host), (error) => error.errorCode === "HOST_UNAVAILABLE");
  const stored = JSON.parse(await readFile(join(dir, "session-message-outbox.json"), "utf8"));
  assert.equal(stored[0].message.id, "m");
});


for (const failure of ["PERMISSION_DENIED: invalid provenance", "FOREIGN KEY constraint failed"]) {
  test(`strict mutation preserves a pending append rejected with ${failure}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-outbox-strict-reject-"));
    const outbox = new PersistenceOutbox(dir, silent);
    const entry = { key: "message:s:m", sessionId: "s", message: { id: "m", content: "must survive" } };
    let started;
    let release;
    const called = new Promise((resolve) => { started = resolve; });
    const blocked = new Promise((resolve) => { release = resolve; });
    const host = mockHost(async () => { started(); await blocked; throw new Error(failure); });
    await outbox.enqueue(entry, () => host);
    await called;
    const preparing = assert.rejects(outbox.prepareSessionMutation("s", () => host), (error) => error.errorCode === "HOST_UNAVAILABLE");
    release();
    await preparing;
    assert.equal(outbox.size(), 1);
    assert.deepEqual(JSON.parse(await readFile(join(dir, "session-message-outbox.json"), "utf8")), [entry]);
    // The old non-mutation flush policy still owns permanent-error disposal.
    await outbox.flush(() => host);
    assert.equal(outbox.size(), 0);
  });
}

test("strict mutation retains the fifth transient failure instead of quarantining it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-strict-quarantine-"));
  const now = { value: 0 };
  const outbox = new PersistenceOutbox(dir, silent, { now: () => now.value });
  const entry = { key: "message:s:m", sessionId: "s", message: { id: "m", content: "must survive" } };
  let attempts = 0;
  const host = mockHost(async () => { attempts++; throw new Error("unclassified refusal"); });
  await outbox.enqueue(entry, () => host);
  await outbox.flush(() => host);
  for (let attempt = 1; attempt < 4; attempt++) {
    now.value += 60_000;
    await outbox.flush(() => host);
  }
  assert.equal(attempts, 4);
  now.value += 60_000;
  await assert.rejects(outbox.prepareSessionMutation("s", () => host), (error) => error.errorCode === "HOST_UNAVAILABLE");
  assert.equal(attempts, 5);
  assert.equal(outbox.size(), 1);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "session-message-outbox.json"), "utf8")), [entry]);
  await assert.rejects(readFile(join(dir, DEAD_LETTER_FILE)), (error) => error.code === "ENOENT");
});

test("concurrent strict drains preserve all target sessions across an active normal flush", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-strict-concurrent-"));
  const outbox = new PersistenceOutbox(dir, silent);
  const entries = ["a", "b"].map((sessionId) => ({ key: `message:${sessionId}:m`, sessionId, message: { id: sessionId } }));
  for (const entry of entries) await outbox.enqueue(entry, () => null);
  let started;
  let release;
  let calls = 0;
  const called = new Promise((resolve) => { started = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const host = mockHost(async () => { calls++; started(); await blocked; throw new Error("PERMISSION_DENIED: refusal"); });
  const ordinary = outbox.flush(() => host);
  await called;
  const preparing = entries.map((entry) => assert.rejects(outbox.prepareSessionMutation(entry.sessionId, () => host), (error) => error.errorCode === "HOST_UNAVAILABLE"));
  release();
  await Promise.all([ordinary, ...preparing]);
  assert.equal(calls, 1, "strict drain never retries the refused append or advances past it");
  assert.equal(outbox.size(), 2);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "session-message-outbox.json"), "utf8")), entries);
});

test("strict mutation accepts duplicate message IDs as durable acknowledgements", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-strict-duplicate-"));
  const outbox = new PersistenceOutbox(dir, silent);
  await outbox.enqueue({ key: "message:s:m", sessionId: "s", message: { id: "m" } }, () => null);
  await outbox.prepareSessionMutation("s", () => mockHost(async () => { throw new Error("UNIQUE constraint failed: messages.id"); }));
  assert.equal(outbox.size(), 0);
});

test("delayed consumption of a rejected outbox load stays observed and fails open (#2272)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-load-observer-"));
  await writeFile(join(dir, "session-message-outbox.json"), "invalid JSON");
  const moduleUrl = new URL("../electron/main/persistence-outbox.ts", import.meta.url).href;
  const source = `
    import assert from "node:assert/strict";
    import { readdirSync, readFileSync } from "node:fs";
    import { PersistenceOutbox } from ${JSON.stringify(moduleUrl)};
    const unhandled = [];
    process.on("unhandledRejection", (error) => unhandled.push(String(error)));
    let loaded;
    const loadReported = new Promise((resolve) => { loaded = resolve; });
    const logs = [];
    const outbox = new PersistenceOutbox(${JSON.stringify(dir)}, (level, message) => { logs.push({ level, message }); loaded(); });
    await loadReported;
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.deepEqual(unhandled, [], "constructor must observe the corrupt load before a later caller awaits it");
    assert.ok(logs.some((entry) => entry.level === "warn" && /corrupt file quarantined/.test(entry.message)), "corrupt outbox load stays observable as a warning");
    const names = readdirSync(${JSON.stringify(dir)}).filter((name) => name.startsWith("session-message-outbox.json.corrupt"));
    assert.equal(names.length, 1, "exactly one timestamped quarantine file");
    assert.equal(readFileSync(${JSON.stringify(dir)} + "/" + names[0], "utf8"), "invalid JSON", "the corrupt bytes are preserved for recovery");
    // Fail open: the backend boots with an empty queue instead of rejecting
    // every launch on a 0-byte/torn outbox file (#2272).
    await outbox.enqueue({ key: "new", sessionId: "s", message: { id: "new" } }, () => null);
    assert.equal(outbox.size(), 1);
    await outbox.flush(() => null);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});

test("settling a session waits for its rows but never beyond the limit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outbox = new PersistenceOutbox(dir, silent);
  const acknowledge = [];
  const host = { isAvailable: () => true, call: () => new Promise((resolve) => acknowledge.push(resolve)) };
  const getHost = () => host;
  const row = (id) => outbox.enqueue({ key: `message:s:${id}`, sessionId: "s", message: { id } }, getHost);
  const until = async (ready) => { while (!ready()) await new Promise((resolve) => setTimeout(resolve, 1)); };

  // The row is queued in the same tick, as `message_end` and `agent_end` arrive.
  void row("final");
  let settled = false;
  const settling = outbox.settleSession("s", getHost, 10_000).then(() => { settled = true; });
  await until(() => acknowledge.length === 1);
  assert.equal(settled, false);
  acknowledge[0]({});
  await settling;
  assert.equal(outbox.size(), 0);

  await row("stuck");
  await outbox.settleSession("other", getHost, 10_000);
  await outbox.settleSession("s", getHost, 5);
  assert.equal(outbox.size(), 1, "an unacknowledged row stays queued");
  await until(() => acknowledge.length === 2);
  acknowledge[1]({});
  // Also covers the queue file, which is rewritten after the acknowledgement.
  await outbox.flush(getHost);
  assert.equal(outbox.size(), 0);
});
