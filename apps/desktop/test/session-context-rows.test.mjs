import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { sameContextRows, stableContextRows } = await import("../src/features/chat/context/context-rows.ts");
const { contextDelegates } = await import("../src/features/chat/context/session-delegates.ts");

const createdAt = "2026-12-05T00:00:00.000Z";
const prompt = { id: "prompt", role: "user", content: "Review the index", createdAt };
const task = {
  id: "task", role: "tool", toolName: "Task", toolCallId: "task", toolStatus: "running", createdAt, content: "",
  toolArgs: { agent: "reviewer", task: "Check ordering" },
  toolResult: { details: { delegationId: "d-1", status: "running", startedAt: 1_000 } },
};
const delegateReply = {
  id: "delegate", role: "assistant", content: "Reading", createdAt, parentToolCallId: "task", agentName: "reviewer",
  modelId: "model-a", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 0 },
};
const edit = { id: "edit", role: "tool", toolName: "Edit", toolCallId: "edit", toolStatus: "success", createdAt, content: "" };
const reply = { id: "reply", role: "assistant", content: "Working", status: "streaming", createdAt };
const base = [prompt, task, delegateReply, edit, reply];
const replace = (rows, id, patch) => rows.map((row) => row.id === id ? { ...row, ...patch } : row);

test("a streaming reply keeps the previously selected transcript", () => {
  const select = stableContextRows((rows) => rows);
  const first = select(base);
  let rows = base;
  for (let frame = 1; frame <= 20; frame++) {
    rows = replace(rows, "reply", { content: `Working ${"token ".repeat(frame)}` });
    assert.equal(select(rows), first, `frame ${frame} kept the reference`);
  }
  const appended = [...rows, { id: "next", role: "assistant", content: "More", createdAt }];
  assert.equal(select(appended), first, "a new reply row is outside the context");
  assert.deepEqual(contextDelegates(first, true), contextDelegates(appended, true), "the kept rows describe the same delegates");
});

test("a delegate reply's text is not context, its usage and model are", () => {
  const select = stableContextRows((rows) => rows);
  const first = select(base);
  const streamed = replace(base, "delegate", { content: "Reading the index reader" });
  assert.equal(select(streamed), first);
  const finished = replace(streamed, "delegate", { usage: { inputTokens: 300, outputTokens: 40, totalTokens: 0 } });
  assert.equal(select(finished), finished);
  assert.equal(contextDelegates(select(finished), true)[0].totalTokens, 340);
  const switched = replace(finished, "delegate", { modelId: "model-b" });
  assert.equal(select(switched), switched);
});

test("tool progress, new, removed or reordered context rows are changes", () => {
  const running = { id: "bash", role: "tool", toolName: "Bash", toolCallId: "bash", toolStatus: "running", createdAt, content: "" };
  const withBash = [...base, running];
  assert.equal(sameContextRows(base, withBash), false, "a new tool row");
  assert.equal(
    sameContextRows(
      base,
      replace(base, "task", { toolResult: { details: { delegationId: "d-1", status: "running", startedAt: 2_000 } } }),
    ),
    false,
    "a delegate tool's streamed progress",
  );
  assert.equal(sameContextRows(withBash, replace(withBash, "bash", { content: "partial output" })), true, "a running Bash stdout chunk is outside the context");
  assert.equal(sameContextRows(withBash, replace(withBash, "bash", { toolStatus: "success" })), false, "a settled status");
  assert.equal(sameContextRows(base, base.filter((row) => row.id !== "edit")), false, "a removed row");
  assert.equal(sameContextRows(base, [prompt, edit, task, delegateReply, reply]), false, "a reordered row");
  assert.equal(sameContextRows(base, [reply, prompt, task, delegateReply, edit]), true, "only non-context rows moved");
});
