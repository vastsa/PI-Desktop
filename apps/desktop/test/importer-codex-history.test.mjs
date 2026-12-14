import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const rootId = "0195729e-1234-7000-8000-012345678901";
const archiveId = "0195729e-1234-7000-8000-012345678902";
const stamp = "2026-03-08T12:00:00.123Z";
const timestamp = Date.parse(stamp);

async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), "pi-codex-history-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeRollout(path, lines) {
  await mkdir(dirname(path), { recursive: true });
  const data = lines.map((line) => JSON.stringify(line)).join("\n");
  await writeFile(path, path.endsWith(".zst") ? zstdCompressSync(data) : data);
}

const record = (type, payload) => ({ timestamp: stamp, type, payload });
const userItem = (text) => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }],
});

function stateDb(root, rows) {
  const db = new DatabaseSync(join(root, "state_5.sqlite"));
  try {
    db.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO projects VALUES ('repo-id', 'Existing project');
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        created_at INTEGER, updated_at INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER,
        model TEXT, model_provider TEXT, archived INTEGER, project_id TEXT, preview TEXT,
        reasoning_effort TEXT
      );
    `);
    const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const [id, file, archived] of rows) {
      insert.run(id, file, "/repo", "Named chat", 12, 13, timestamp, timestamp + 2000,
        "state-model", "codex-provider", archived, "repo-id", "First input", "high");
    }
  } finally {
    db.close();
  }
}

test("lists the indexed chats and unindexed archive without a 250-file cap", async () => {
  const { scanCodexHistory } = await import("../electron/main/importers/codex-history.ts");
  await fixture(async (root) => {
    stateDb(root, Array.from({ length: 252 }, (_, i) => [
      i === 0 ? rootId : `thread-${i}`,
      join(root, "sessions", `rollout-${i}.jsonl`),
      i === 1 ? 1 : 0,
    ]));
    await writeRollout(join(root, "archived_sessions", `rollout-${archiveId}.jsonl.zst`), [
      record("session_meta", { id: archiveId, cwd: "/old/archive", timestamp: stamp }),
      record("turn_context", { turn_id: "old-turn", model: "legacy-model" }),
      record("response_item", userItem("Archived without an index")),
    ]);

    const result = await scanCodexHistory(root);
    assert.equal(result.truncated, false);
    assert.equal(result.sessions.length, 253);
    const active = result.sessions.find((session) => session.externalId === rootId);
    assert.equal(active.title, "Named chat");
    assert.equal(active.projectLabel, "Existing project");
    assert.equal(active.createdAt, stamp);
    assert.equal(active.updatedAt, "2026-03-08T12:00:02.123Z");
    assert.equal(active.projectPath, "/repo");
    assert.equal(active.model, "state-model");
    assert.equal(active.archived, false);
    assert.equal(result.sessions.find((session) => session.externalId === "thread-1").archived, true);
    const archived = result.sessions.find((session) => session.externalId === archiveId);
    assert.equal(archived.archived, true);
    assert.equal(archived.model, "legacy-model");
    assert.equal(archived.title, "Archived without an index");
  });
});

test("imports an archived rollout after its indexed active path became stale", async () => {
  const { scanCodexHistory, convertCodexHistory } = await import("../electron/main/importers/codex-history.ts");
  await fixture(async (root) => {
    const active = join(root, "sessions", `rollout-${rootId}.jsonl`);
    const archived = join(root, "archived_sessions", `rollout-${rootId}.jsonl.zst`);
    stateDb(root, [[rootId, active, 0]]);
    await writeRollout(archived, [
      record("session_meta", { id: rootId, cwd: "/repo" }),
      record("response_item", userItem("Saved before the archive move")),
    ]);

    const [chat] = (await scanCodexHistory(root)).sessions;
    assert.equal(chat.archived, true);
    assert.equal(chat.filePath, archived);
    const imported = await convertCodexHistory(chat);
    assert.deepEqual(imported.messages.map(({ content }) => content), ["Saved before the archive move"]);
  });
});

test("lists user chats only and recovers missing titles from the index or rollout", async () => {
  const { scanCodexHistory } = await import("../electron/main/importers/codex-history.ts");
  await fixture(async (root) => {
    const workerId = "0195729e-1234-7000-8000-012345678903";
    const legacyWorkerId = "0195729e-1234-7000-8000-012345678904";
    const rawWorkerId = "0195729e-1234-7000-8000-012345678905";
    const untitledId = "0195729e-1234-7000-8000-012345678906";
    const file = (id, archived = false) => join(root, archived ? "archived_sessions" : "sessions", `rollout-${id}.jsonl.zst`);
    const projectPath = process.platform === "win32" ? String.raw`X:\Projects\Example` : "/repo";
    const sourcePath = process.platform === "win32" ? String.raw`\\?\X:\Projects\Example` : projectPath;
    stateDb(root, [
      [rootId, file(rootId), 0],
      [archiveId, file(archiveId, true), 1],
      [workerId, file(workerId), 0],
      [legacyWorkerId, file(legacyWorkerId, true), 1],
      [untitledId, file(untitledId, true), 1],
    ]);
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    db.exec("ALTER TABLE threads ADD COLUMN thread_source TEXT; ALTER TABLE threads ADD COLUMN source TEXT");
    db.prepare("UPDATE threads SET title=id, preview=NULL, cwd=?").run(sourcePath);
    db.prepare("UPDATE threads SET thread_source='subagent' WHERE id=?").run(workerId);
    db.prepare("UPDATE threads SET source=? WHERE id=?")
      .run(JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: rootId } } }), legacyWorkerId);
    db.close();
    await writeFile(join(root, "session_index.jsonl"), JSON.stringify({ id: rootId, thread_name: "Saved title" }));
    await writeRollout(file(archiveId, true), [
      record("session_meta", { id: archiveId, cwd: sourcePath }),
      record("response_item", userItem("Recover this title from the first user message")),
    ]);
    for (const id of [workerId, legacyWorkerId]) {
      await writeRollout(file(id, id === legacyWorkerId), [
        record("session_meta", { id, cwd: sourcePath }),
        record("response_item", userItem("Internal task")),
      ]);
    }
    await writeRollout(file(rawWorkerId), [
      record("session_meta", { id: rawWorkerId, source: { subagent: "review" } }),
      record("response_item", userItem("Another internal task")),
    ]);
    const { sessions } = await scanCodexHistory(root);
    const chats = new Map(sessions.map((row) => [row.externalId, row]));
    assert.deepEqual(new Set(chats.keys()), new Set([rootId, archiveId, untitledId]));
    assert.equal(chats.get(rootId).title, "Saved title");
    assert.equal(chats.get(rootId).projectPath, projectPath);
    assert.equal(chats.get(archiveId).title, "Recover this title from the first user message");
    assert.ok(chats.get(archiveId).archived);
    assert.notEqual(chats.get(untitledId).title, untitledId);
  });
});

test("can stop early while reading a compressed rollout title", async () => {
  const { scanRollout } = await import("../electron/main/importers/codex-rollout.ts");
  await fixture(async (root) => {
    const file = join(root, "sessions", `rollout-${rootId}.jsonl.zst`);
    await writeRollout(file, [
      record("session_meta", { id: rootId }),
      record("response_item", userItem("Find the title")),
      ...Array.from({ length: 256 }, () => record("response_item", userItem(randomBytes(1024).toString("base64")))),
    ]);
    assert.equal((await scanRollout(root, file, false, true)).title, "Find the title");
  });
});

test("keeps other chats visible when a compressed rollout is damaged", async () => {
  const { scanCodexHistory } = await import("../electron/main/importers/codex-history.ts");
  await fixture(async (root) => {
    const healthy = join(root, "sessions", `rollout-${rootId}.jsonl.zst`);
    const damaged = join(root, "sessions", `rollout-${archiveId}.jsonl.zst`);
    await writeRollout(healthy, [
      record("session_meta", { id: rootId }),
      record("response_item", userItem("A readable chat")),
    ]);
    await writeFile(damaged, "Incomplete compressed rollout");
    const result = await scanCodexHistory(root);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.sessions.map((session) => session.title), ["A readable chat"]);
  });
});

test("converts SQLite items in source order using per-turn rollout models", async () => {
  const { scanCodexHistory, convertCodexHistory } = await import("../electron/main/importers/codex-history.ts");
  await fixture(async (root) => {
    const rollout = join(root, "sessions", `rollout-${rootId}.jsonl`);
    stateDb(root, [[rootId, rollout, 0]]);
    await writeRollout(rollout, [
      record("session_meta", { id: rootId, cwd: "/repo" }),
      record("turn_context", { turn_id: "turn-1", model: "model-a", effort: "medium" }),
      record("turn_context", { turn_id: "turn-1", effort: "medium" }),
      record("event_msg", { type: "token_count", info: { model_context_window: 258400, last_token_usage: {
        input_tokens: 183303, cached_input_tokens: 181120, output_tokens: 2768,
        reasoning_output_tokens: 997, total_tokens: 186071,
      } } }),
      record("turn_context", { turn_id: "turn-2", model: "model-b", effort: "high" }),
    ]);
    const db = new DatabaseSync(join(root, "thread_history_1.sqlite"));
    try {
      db.exec(`
        CREATE TABLE thread_turns (
          thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, started_at INTEGER, completed_at INTEGER
        );
        CREATE TABLE thread_items (
          thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER,
          item_json TEXT, item_type TEXT, started_at_ms INTEGER, completed_at_ms INTEGER
        );
      `);
      db.prepare("INSERT INTO thread_turns VALUES (?, 'turn-1', 1, ?, ?)").run(rootId, 20, 25);
      const insert = db.prepare("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const items = [
        ["turn-1", "question", { type: "userMessage", content: [
          { type: "text", text: "Question with line breaks\nand spaces  " },
          { type: "image", url: "data:image/png;base64,AAAA" },
          { type: "image", url: "https://example.invalid/an-image" },
        ] }],
        ["turn-1", "early", { type: "agentMessage", phase: "commentary", text: "I’ll inspect it." }],
        ["turn-1", "shell", { type: "commandExecution", command: "display-fixture", cwd: "/repo",
          aggregatedOutput: "fixture output", status: "failed", exitCode: 1 }],
        ["turn-1", "reason", { type: "reasoning", summary: ["Visible summary"], encrypted_content: "opaque" }],
        ["turn-1", "answer", { type: "agentMessage", phase: "final_answer", text: "Done." }],
        ["turn-2", "search", { type: "webSearch", query: "fixture", results: [{ title: "Test", url: "https://example.invalid" }] }],
        ["turn-2", "mcp", { type: "mcpToolCall", server: "fixture", tool: "snapshot",
          result: { content: [{ type: "text", text: "Captured" }, { type: "image", mimeType: "image/png", data: "AAAA" }] } }],
        ["turn-2", "later", { type: "agentMessage", text: "Another model." }],
      ];
      for (const [index, [turn, id, item]] of Array.from(items.entries()).reverse()) {
        insert.run(rootId, turn, id, index + 10, timestamp + index, JSON.stringify(item), item.type, null, null);
      }
    } finally {
      db.close();
    }
    const [summary] = (await scanCodexHistory(root)).sessions;
    const { session, messages } = await convertCodexHistory(summary);
    assert.equal(session.id, `import-codex-${rootId}`);
    assert.equal(session.modelId, null);
    assert.equal(session.providerId, null);
    assert.deepEqual(messages.map((message) => message.id), ["question", "early", "shell", "reason", "answer", "search", "mcp", "later"]);
    assert.equal(messages[0].content, "Question with line breaks\nand spaces  ");
    assert.deepEqual(messages[0].sourceImages, [{ dataUrl: "data:image/png;base64,AAAA" }]);
    assert.equal(messages[1].modelId, "model-a");
    assert.equal(messages[1].reasoningEffort, "medium");
    assert.equal(messages[1].turnId, "turn-1");
    assert.equal(messages[2].toolStatus, "error");
    assert.equal(messages[2].content, "fixture output");
    assert.equal(messages[2].toolCompletedAt, undefined);
    assert.equal(messages[3].thinking, "Visible summary");
    assert.equal(messages[3].thinkingDisplayOnly, true);
    assert.equal(messages[3].content, "");
    assert.equal(messages[4].createdAt, "2026-03-08T12:00:00.127Z");
    assert.deepEqual(messages[4].usage, {
      inputTokens: 2183, cacheReadTokens: 181120, outputTokens: 2768,
      totalTokens: 186071, reasoningTokens: 997, contextWindowTokens: 258400,
    });
    assert.equal(messages[1].usage, undefined);
    const { attachHistoricalCodexWindows } = await import("../electron/main/importers/codex-history.ts");
    const previous = { ...messages[4], usage: { ...messages[4].usage, contextWindowTokens: undefined } };
    const live = { ...previous, id: "live", usage: { ...previous.usage, usageOrigin: "pi" } };
    const differentRequest = { ...previous, id: "different-request", usage: { ...previous.usage, totalTokens: 200000 } };
    const restored = await attachHistoricalCodexWindows(session.id, [previous, live, differentRequest], root);
    assert.deepEqual(restored.map((row) => row.usage.contextWindowTokens), [258400, undefined, undefined]);
    assert.equal(messages[5].toolName, "webSearch");
    assert.deepEqual(messages[6].sourceImages, [{ dataUrl: "data:image/png;base64,AAAA" }]);
    assert.doesNotMatch(messages[6].content, /AAAA/);
    assert.equal(messages[7].modelId, "model-b");
    assert.equal(messages[7].turnId, "turn-2");
    assert.doesNotMatch(JSON.stringify(messages), /opaque/);
  });
});

test("falls back to compressed legacy messages, tool output and cached images", async () => {
  const { scanCodexHistory, convertCodexHistory } = await import("../electron/main/importers/codex-history.ts");
  await fixture(async (root) => {
    const rollout = join(root, "archived_sessions", `rollout-${archiveId}.jsonl.zst`);
    const imagePath = join(root, "attachments", "fixture.png");
    await writeRollout(rollout, [
      record("session_meta", { id: archiveId, cwd: "/legacy", timestamp: stamp }),
      record("event_msg", { type: "task_started", turn_id: "old-turn" }),
      record("turn_context", { turn_id: "old-turn", model: "legacy-model" }),
      record("response_item", { ...userItem("Prompt"), id: "img-user", content: [
        { type: "input_text", text: "Prompt" },
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        { type: "local_image", path: imagePath },
      ] }),
      record("response_item", { type: "function_call", id: "call", call_id: "old-call",
        name: "fixture-tool", arguments: '{"fixture":1}' }),
      record("response_item", { type: "function_call_output", id: "result", call_id: "old-call", output: "Result" }),
      record("response_item", { type: "message", id: "answer", role: "assistant", content: [{ type: "output_text", text: "Answer" }] }),
    ]);
    await mkdir(dirname(imagePath), { recursive: true });
    await writeFile(imagePath, "");
    const [summary] = (await scanCodexHistory(root)).sessions;
    const { messages } = await convertCodexHistory(summary);
    assert.deepEqual(messages.map((message) => message.id), ["img-user", "result", "answer"]);
    assert.equal(messages[1].toolName, "fixture-tool");
    assert.equal(messages[1].toolCallId, "old-call");
    assert.deepEqual(messages[1].toolArgs, { fixture: 1 });
    assert.equal(messages[1].toolResult, "Result");
    assert.deepEqual(messages[0].sourceImages, [{ dataUrl: "data:image/png;base64,AAAA" }, { path: imagePath }]);
    assert.equal(messages[2].modelId, "legacy-model");
    assert.equal(messages[2].turnId, "old-turn");
  });
});

test("recovers a missing local image from its matching projected user message", async () => {
  const { scanCodexHistory, convertCodexHistory } = await import("../electron/main/importers/codex-history.ts");
  const { materializeImportedImages } = await import("../electron/main/importers/imported-images.ts");
  await fixture(async (root) => {
    const rollout = join(root, "sessions", `rollout-${rootId}.jsonl.zst`);
    const screenshot = join(root, "deleted", "screenshot.png");
    const different = join(root, "other", "screenshot.png");
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/V0AAAAASUVORK5CYII=";
    const prompt = "# Files mentioned by the user:\n\n## My request for Codex:\nCheck the screenshot.";
    const indexedItem = { type: "userMessage", content: [{ type: "text", text: prompt }, { type: "localImage", path: screenshot }] };
    const images = (path) => record("response_item", {
      type: "message", role: "user", content: [
        { type: "input_text", text: prompt },
        { type: "input_text", text: `<image name=[Image #1] path="${path}">` },
        { type: "input_image", image_url: png },
        { type: "input_text", text: "</image>" },
      ],
    });
    stateDb(root, [[rootId, rollout, 0]]);
    await writeRollout(rollout, [
      record("session_meta", { id: rootId, cwd: root }),
      record("turn_context", { turn_id: "good" }), images(screenshot),
      record("turn_context", { turn_id: "wrong-path" }), images(different),
      record("turn_context", { turn_id: "ambiguous" }), images(screenshot),
    ]);
    const db = new DatabaseSync(join(root, "thread_history_1.sqlite"));
    try {
      db.exec(`
        CREATE TABLE thread_items (
          thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, item_json TEXT
        );
      `);
      const insert = db.prepare("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?)");
      for (const [ordinal, [id, turn]] of [["one", "good"], ["two", "wrong-path"], ["three", "ambiguous"], ["four", "ambiguous"]].entries()) {
        insert.run(rootId, turn, id, ordinal, JSON.stringify(indexedItem));
      }
    } finally {
      db.close();
    }

    const [summary] = (await scanCodexHistory(root)).sessions;
    const converted = await convertCodexHistory(summary);
    const { messages } = converted;
    assert.deepEqual(messages.map(({ id }) => id), ["one", "two", "three", "four"]);
    assert.ok(messages.every(({ content }) => content === prompt));
    assert.deepEqual(messages.map(({ sourceImages }) => sourceImages), [
      [{ path: screenshot, fallbackDataUrl: png }],
      [{ path: screenshot }], [{ path: screenshot }], [{ path: screenshot }],
    ]);
    assert.deepEqual(await materializeImportedImages(root, converted, root), { missing: 3, unsupported: 0, unreadable: 0 });
    assert.equal(messages[0].attachments[0].name, "screenshot.png");
    assert.ok(messages.slice(1).every(({ attachments }) => !attachments));
    assert.ok(messages.every((message) => !("sourceImages" in message)));
  });
});

test("follows a relocated rollout and adds events newer than the SQLite projection", async () => {
  const { scanCodexHistory, convertCodexHistory } = await import("../electron/main/importers/codex-history.ts");
  await fixture(async (root) => {
    const newPath = join(root, "archived_sessions", `rollout-${archiveId}.jsonl`);
    const oldPath = join(root, "sessions", `rollout-${archiveId}.jsonl`);
    stateDb(root, [[archiveId, oldPath, 1]]);
    const first = [
      record("session_meta", { id: archiveId, cwd: "/repo" }),
      record("turn_context", { turn_id: "one", model: "model-a" }),
      record("response_item", { ...userItem("Older question"), id: "question" }),
    ];
    const newer = [
      record("turn_context", { turn_id: "two", model: "model-b" }),
      record("response_item", { ...userItem("<span>Question about HTML</span>"), id: "new-question" }),
      record("response_item", { type: "message", id: "new-answer", role: "assistant", content: [
        { type: "output_text", text: "A new answer" },
      ] }),
    ];
    await writeRollout(newPath, [...first, ...newer]);
    const db = new DatabaseSync(join(root, "thread_history_1.sqlite"));
    try {
      db.exec(`
        CREATE TABLE thread_history_projection_state (
          thread_id TEXT PRIMARY KEY, next_rollout_ordinal INTEGER, next_rollout_byte_offset INTEGER
        );
        CREATE TABLE thread_items (
          thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, item_json TEXT
        );
      `);
      db.prepare("INSERT INTO thread_items VALUES (?, 'one', 'question', 2, ?)").run(archiveId,
        JSON.stringify({ type: "userMessage", content: [{ type: "text", text: "Older question" }] }));
      const offset = Buffer.byteLength(first.map(JSON.stringify.bind(JSON)).join("\n") + "\n");
      db.prepare("INSERT INTO thread_history_projection_state VALUES (?, ?, ?)").run(archiveId, first.length, offset);
    } finally {
      db.close();
    }

    const [summary] = (await scanCodexHistory(root)).sessions;
    assert.equal(summary.filePath, newPath);
    const { messages } = await convertCodexHistory(summary);
    assert.deepEqual(messages.map((message) => message.id), ["question", "new-question", "new-answer"]);
    assert.equal(messages[1].content, "<span>Question about HTML</span>");
    assert.equal(messages[2].modelId, "model-b");
  });
});
