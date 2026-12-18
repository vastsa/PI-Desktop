import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { getTranscriptProjection } = await import("../src/lib/transcript-projection.ts");
const { upsertLiveSessionMessage } = await import("../src/lib/session-transcript.ts");
const { latestTurnContextInspector } = await import("../src/lib/latest-turn-context.ts");
const { buildConversationMinimapMarkers } = await import("../src/lib/conversation-minimap.ts");
const { getAssistantTurnSummary } = await import("../src/lib/transcript-summary.ts");

const usage = { inputTokens: 20, outputTokens: 5, totalTokens: 25 };
const message = (id, role, content, extra = {}) => ({
  id, role, content, createdAt: "2026-09-30T00:00:00.000Z", ...extra,
});

test("model system records remain hidden after loading and live projection updates", () => {
  const state = message("state", "system", "", { modelSystem: {
    version: 1, beforeMessageId: "user", messageJson: JSON.stringify({ role: "system", content: "Instructions", timestamp: 1 }),
  } });
  const user = message("user", "user", "Hello");
  const notice = message("notice", "system", "Visible notice");
  let rows = [state, user, notice];
  assert.deepEqual(assertProjection(rows).visible.map((row) => row.id), ["user", "notice"]);
  rows = upsertLiveSessionMessage(rows, message("answer", "assistant", "Hello back"));
  assert.deepEqual(assertProjection(rows).visible.map((row) => row.id), ["user", "notice", "answer"]);
  assert.equal(rows[0], state);
});

function assertProjection(messages, compactions) {
  const actual = getTranscriptProjection(messages, compactions);
  const expected = buildTranscriptEntries(messages, compactions);
  assert.deepEqual(actual.entries, expected.entries);
  assert.deepEqual(actual.visible, expected.visible);
  assert.deepEqual(actual.history, expected.entries.slice(0, -1));
  return actual;
}

test("a hidden metrics carrier updates through the incremental projection", () => {
  const hidden = (usage) => message("hidden", "assistant", "", {
    thinking: "[reasoning not retained for this turn]",
    usage, status: "complete", responseDurationMs: 600, responseOutputTokens: usage.outputTokens, turnId: "turn",
  });
  const first = { operationId: "op-carrier", aggregation: "operation", inputTokens: 3, outputTokens: 6, totalTokens: 9 };
  const rows = [
    message("user", "user", "Run", { turnId: "turn" }),
    hidden(first),
    message("call", "tool", "", { toolName: "Read", toolCallId: "c1", turnId: "turn" }),
    message("answer", "assistant", "Done", { turnId: "turn" }),
  ];
  const before = assertProjection(rows);
  const turnBefore = before.entries.find((entry) => entry.kind === "assistant-turn");
  assert.equal(getAssistantTurnSummary(turnBefore).usage?.outputTokens, 6);
  assert.deepEqual(before.visible.map((row) => row.id), ["user", "call", "answer"]);

  // The invisible row settles with a larger output count; the incremental
  // projection must patch its carrier part instead of dropping the update.
  const second = { ...first, outputTokens: 11, totalTokens: 14 };
  const next = upsertLiveSessionMessage(rows, hidden(second));
  const after = assertProjection(next);
  const turnAfter = after.entries.find((entry) => entry.kind === "assistant-turn");
  assert.equal(getAssistantTurnSummary(turnAfter).usage?.outputTokens, 11);
  assert.equal(getAssistantTurnSummary(turnAfter).responseOutputTokens, 11);
  assert.equal(getAssistantTurnSummary(turnAfter).responseDurationMs, 600);
  assert.deepEqual(after.visible.map((row) => row.id), ["user", "call", "answer"]);
});

test("an invisible row that gains usage later rebuilds into a carrier in both paths", () => {
  const hidden = (extra) => message("hidden", "assistant", "", {
    thinking: "[reasoning not retained for this turn]", status: "complete", turnId: "turn", ...extra,
  });
  const rows = [
    message("user", "user", "Run", { turnId: "turn" }),
    hidden({}),
    message("call", "tool", "", { toolName: "Read", toolCallId: "c1", turnId: "turn" }),
    message("answer", "assistant", "Done", { turnId: "turn" }),
  ];
  const before = assertProjection(rows);
  assert.deepEqual(before.entries.map((entry) => entry.kind), ["message", "assistant-turn"]);
  assert.deepEqual(before.entries[1].parts.map((part) => part.kind), ["activity", "message"]);

  const usage = { operationId: "op-1", aggregation: "operation", inputTokens: 2, outputTokens: 3, totalTokens: 5 };
  const next = upsertLiveSessionMessage(rows, hidden({ usage, responseDurationMs: 400, responseOutputTokens: 3 }));
  const after = assertProjection(next);
  const turn = after.entries[1];
  assert.deepEqual(turn.parts.map((part) => part.kind), ["metrics", "activity", "message"]);
  assert.equal(getAssistantTurnSummary(turn).usage?.outputTokens, 3);
  assert.equal(getAssistantTurnSummary(turn).responseDurationMs, 400);
  assert.deepEqual(after.visible.map((row) => row.id), ["user", "call", "answer"]);
});

test("a hidden carrier that gains prose becomes a visible message in both paths", () => {
  const usage = { operationId: "op-2", aggregation: "operation", inputTokens: 2, outputTokens: 3, totalTokens: 5 };
  const row = (extra) => message("row", "assistant", "", {
    status: "complete", turnId: "turn", usage, responseDurationMs: 400, responseOutputTokens: 3, ...extra,
  });
  const rows = [
    message("user", "user", "Run", { turnId: "turn" }),
    row({}),
  ];
  const before = assertProjection(rows);
  assert.deepEqual(before.entries.map((entry) => entry.kind), ["message"]);
  assert.deepEqual(before.visible.map((item) => item.id), ["user"]);

  const next = upsertLiveSessionMessage(rows, row({ content: "Now visible" }));
  const after = assertProjection(next);
  assert.deepEqual(after.entries.map((entry) => entry.kind), ["message", "assistant-turn"]);
  const turn = after.entries[1];
  assert.deepEqual(turn.parts.map((part) => part.kind), ["message"]);
  assert.equal(getAssistantTurnSummary(turn).usage?.outputTokens, 3);
  assert.deepEqual(after.visible.map((item) => item.id), ["user", "row"]);
});

test("a streaming hidden reply settles into a carrier in both paths", () => {
  const usage = { operationId: "op-3", aggregation: "operation", inputTokens: 2, outputTokens: 4, totalTokens: 6 };
  const row = (status) => message("hidden", "assistant", "", {
    thinking: "[reasoning not retained for this turn]", status, turnId: "turn",
    usage, responseDurationMs: 300, responseOutputTokens: 4,
  });
  const rows = [
    message("user", "user", "Run", { turnId: "turn" }),
    row("streaming"),
    message("call", "tool", "", { toolName: "Read", toolCallId: "c1", turnId: "turn" }),
    message("answer", "assistant", "Done", { turnId: "turn" }),
  ];
  const before = assertProjection(rows);
  assert.deepEqual(before.entries[1].parts.map((part) => part.kind), ["activity", "message"],
    "a streaming hidden row is not a settled carrier");

  const next = upsertLiveSessionMessage(rows, row("complete"));
  const after = assertProjection(next);
  assert.deepEqual(after.entries[1].parts.map((part) => part.kind), ["metrics", "activity", "message"]);
  assert.equal(getAssistantTurnSummary(after.entries[1]).usage?.outputTokens, 4);
  assert.deepEqual(after.visible.map((item) => item.id), ["user", "call", "answer"]);
});

test("a script child's streaming result updates the parent without mutating the prior projection", () => {
  const parent = message("script", "tool", "", { toolName: "codemode", toolCallId: "script", turnId: "turn" });
  const child = message("call", "tool", "", {
    toolName: "Write", toolCallId: "script/1", nestedParentToolCallId: "script", toolStatus: "running", turnId: "turn",
  });
  let rows = [parent, child];
  const before = assertProjection(rows);
  const completed = { ...child, toolStatus: "success", content: "Written" };
  rows = upsertLiveSessionMessage(rows, completed);
  const after = assertProjection(rows);
  assert.equal(before.entries[0].parts[0].items[0].nested[0].toolStatus, "running");
  assert.equal(after.entries[0].parts[0].items[0].nested[0].toolStatus, "success");
  assert.equal(after.visible.length, 1);
  rows = upsertLiveSessionMessage(rows, { ...completed, nestedParentToolCallId: "other" });
  assert.equal(assertProjection(rows).visible.length, 2);
});

test("appending tool calls does not reread completed parent or delegate text", () => {
  let reads = 0;
  let messages = [message("user", "user", "Continue"), message("task", "tool", "running", {
    toolName: "Task", toolCallId: "call", toolArgs: {},
  })];
  for (let index = 0; index < 1_000; index++) {
    const row = message(`old-${index}`, "assistant", "", index % 2
      ? { parentToolCallId: "call", agentName: "worker" } : {});
    Object.defineProperty(row, "content", {
      enumerable: true,
      get() { reads++; return " Completed response. ".repeat(36); },
    });
    messages.push(row);
  }
  const before = getTranscriptProjection(messages);
  reads = 0;
  for (let index = 0; index < 3; index++) {
    messages = upsertLiveSessionMessage(messages, message(`new-tool-${index}`, "tool", "", {
      toolName: "Read", toolCallId: `new-tool-${index}`, toolStatus: "running",
    }));
    getTranscriptProjection(messages);
  }
  assert.equal(reads, 0, "structural appends must reuse immutable content facts");
  assert.equal(before.entries[1].parts.at(-1).kind, "message", "old snapshots stay unchanged");
  assertProjection(messages);
  // A same-id replacement is a new immutable snapshot and must invalidate text.
  messages = upsertLiveSessionMessage(messages, message("old-0", "assistant", "  ", { thinking: "Still thinking" }));
  const updated = assertProjection(messages);
  assert.equal(updated.entries[1].anchorId, "old-2");
  assert.equal(updated.entries[1].parts[1].items[0].message.thinking, "Still thinking");
});

for (const count of [100, 1_000, 10_784]) {
  test(`${count} loaded messages: one tail delta does not read historical content`, () => {
    let reads = 0;
    let messages = Array.from({ length: count - 1 }, (_, index) => {
      const row = message(`m-${index}`, index % 2 ? "assistant" : "user", "", index % 2 ? { usage } : {});
      Object.defineProperty(row, "content", {
        enumerable: true,
        get() { reads++; return "Synthetic historical content. ".repeat(36); },
      });
      return row;
    });
    messages.push(message("tail", "assistant", "Live", { status: "streaming" }));
    const before = getTranscriptProjection(messages);
    const inspector = latestTurnContextInspector(messages, {}, []);
    buildConversationMinimapMarkers(before.visible);
    messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), content: "Live delta" });
    reads = 0;
    const after = getTranscriptProjection(messages);
    const nextInspector = latestTurnContextInspector(messages, {}, []);
    buildConversationMinimapMarkers(after.visible);
    assert.equal(reads, 0, "completed content must stay out of the update path");
    assert.equal(after.history, before.history);
    assert.equal(nextInspector, inspector, "unchanged context statistics retain their identity");
    assertProjection(messages);
  });
}

test("the first tool output does not rebuild unrelated completed history", () => {
  let reads = 0;
  let messages = Array.from({ length: 1_000 }, (_, index) => {
    const row = message(`m-${index}`, index % 2 ? "assistant" : "user", "");
    Object.defineProperty(row, "content", {
      enumerable: true, get() { reads++; return "Completed content"; },
    });
    return row;
  });
  messages.push(message("tool", "tool", "", { toolName: "Bash", toolCallId: "tool", toolStatus: "running" }));
  const before = getTranscriptProjection(messages);
  messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), content: "First output", toolResult: "First output" });
  reads = 0;
  const after = getTranscriptProjection(messages);
  assert.equal(reads, 0);
  assert.equal(after.history, before.history);
  assertProjection(messages);
});

test("one giant turn preserves completed activity parts and old snapshots", () => {
  let messages = [message("user", "user", "Work")];
  for (let index = 0; index < 300; index++) {
    messages.push(message(`tool-${index}`, "tool", "result", { toolName: "Read", toolCallId: `tool-${index}` }));
    messages.push(message(`answer-${index}`, "assistant", `Answer ${index}`, { usage }));
  }
  messages.push(message("tail", "assistant", "Live", { thinking: "Plan", status: "streaming" }));
  const before = assertProjection(messages);
  const oldSource = messages;
  messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), thinking: "Plan more", content: "Live more" });
  const after = assertProjection(messages);
  assert.equal(after.entries[1].parts[0], before.entries[1].parts[0]);
  assert.equal(before.entries[1].parts.at(-1).message.content, "Live");
  assert.equal(after.entries[1].parts.at(-1).message.content, "Live more");
  assert.equal(getTranscriptProjection(oldSource), before);
});

test("skipped generations and old deferred reads preserve every changed row", () => {
  let messages = [message("u", "user", "Work"), ...Array.from({ length: 160 }, (_, index) => message(`a-${index}`, "assistant", `Answer ${index}`))];
  const original = messages;
  const first = assertProjection(messages);
  const middle = upsertLiveSessionMessage(messages, { ...messages[3], content: "Changed early" });
  messages = upsertLiveSessionMessage(middle, { ...middle[130], content: "Changed later" });
  const newest = assertProjection(messages);
  assertProjection(middle);
  assert.equal(getTranscriptProjection(original), first);
  assert.equal(getTranscriptProjection(messages), newest);
  messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), content: "Tail" });
  assertProjection(messages);
});

test("interleaved delegate text patches every answer/thinking slot, not a guessed tail", () => {
  let messages = [
    message("u", "user", "Run delegates"),
    message("task", "tool", "running", { toolName: "Task", toolCallId: "call", toolArgs: {}, toolResult: {} }),
    message("child", "assistant", "Child answer", { parentToolCallId: "call", agentName: "worker", thinking: "Child reasoning" }),
    message("parent", "assistant", "Parent answer"),
  ];
  const before = assertProjection(messages);
  messages = upsertLiveSessionMessage(messages, { ...messages[2], content: "Child answer updated", thinking: "Child reasoning updated" });
  const after = assertProjection(messages);
  const items = after.entries[1].parts[0].items[0].delegate.items;
  assert.equal(items[0].message, messages[2]);
  assert.equal(items[1].message, messages[2]);
  assert.equal(after.entries[1].parts[1], before.entries[1].parts[1]);
  assert.equal(before.entries[1].parts[0].items[0].delegate.items[1].message.content, "Child answer");
});

test("structural visibility, compaction, resume, rewrite and duplicate inputs match full grouping", () => {
  let messages = [message("u", "user", "Work"), message("a", "assistant", "", { thinking: "Reason" })];
  const compactions = [{ id: "compact", throughMessageId: "a", generation: 1, summaryTokens: 10, summarized: true }];
  assertProjection(messages);
  for (const change of [
    { content: "First text" }, { thinking: "" }, { content: "  " },
    { error: { code: "FAILED", message: "Failed" } }, { content: "Recovered", error: undefined },
  ]) {
    messages = upsertLiveSessionMessage(messages, { ...messages[1], ...change });
    assertProjection(messages);
    assertProjection(messages, compactions);
  }
  messages = upsertLiveSessionMessage(messages, message("task-1", "tool", "done", {
    toolName: "Task", toolCallId: "call-1", toolResult: { details: { delegationId: "delegate" } },
  }));
  messages = upsertLiveSessionMessage(messages, message("child", "assistant", "Report", { parentToolCallId: "call-1" }));
  assertProjection(messages);
  messages = upsertLiveSessionMessage(messages, message("task-2", "tool", "done", {
    toolName: "Task", toolCallId: "call-2", toolArgs: { resume: "delegate" },
  }));
  assertProjection(messages);
  messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), toolArgs: {} });
  assertProjection(messages);
  assertProjection([message("older", "user", "Older"), ...messages]);
  assertProjection(messages.slice(2));
  assertProjection([...messages, { ...messages[1], content: "Duplicate" }]);
});

test("deterministic replacement sequences match grouping after each update", () => {
  let messages = [message("u", "user", "Work")];
  for (let index = 0; index < 80; index++) {
    messages.push(message(`a-${index}`, "assistant", `Text ${index}`, { thinking: index % 2 ? "Reason" : "", usage }));
    messages.push(message(`tool-${index}`, "tool", "Result", { toolName: "Read", toolCallId: `tool-${index}` }));
  }
  assertProjection(messages);
  for (let step = 0; step < 100; step++) {
    const index = 1 + ((step * 37) % (messages.length - 1));
    messages = upsertLiveSessionMessage(messages, {
      ...messages[index], content: `Replacement ${step}`,
      ...(step % 11 === 0 ? { thinking: "New reasoning" } : {}),
    });
    assertProjection(messages);
  }
});

test("the minimap never reads assistant bodies and marks only user messages", () => {
  let reads = 0;
  const later = message("later", "assistant", "");
  Object.defineProperty(later, "content", { get() { reads++; return "x".repeat(100_000); } });
  const markers = buildConversationMinimapMarkers([
    message("u", "user", "Question"), message("first", "assistant", "a".repeat(280)),
    later, message("system", "system", "Boundary"), message("after-system", "assistant", "Same marker"),
    message("u2", "user", "Next"), message("a2", "assistant", "Second answer"),
  ]);
  assert.equal(reads, 0);
  assert.deepEqual(markers.map(({ id }) => id), ["u", "u2"]);
});
