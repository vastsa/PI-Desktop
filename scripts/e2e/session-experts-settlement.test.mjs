// Regression coverage for the persisted transcript shape returned by
// host-core session.get. UiMessage has no top-level stopReason or toolCallId on
// assistant rows, so an empty tool-call assistant row is persisted as
// `{ role: "assistant", status: "complete", content: "" }`. A settled-parent
// check must not treat that intermediate row as the final parent reply while
// the final text row is still queued in Main's persistence outbox.
import assert from "node:assert/strict";
import test from "node:test";
import { hasSettledParent } from "./session-experts-fixtures.mjs";

const userRow = (content) => ({ role: "user", status: "complete", content });
const toolCallRow = () => ({ role: "assistant", status: "complete", content: "" });
const toolRow = (toolCallId) => ({
  role: "tool",
  status: "complete",
  toolCallId,
  content: "{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}",
});
const finalRow = (content) => ({ role: "assistant", status: "complete", content });
const errorRow = () => ({ role: "assistant", status: "error", content: "" });
const streamingRow = () => ({ role: "assistant", status: "streaming", content: "partial" });
const subagentRow = (parentToolCallId, content = "") => ({
  role: "assistant",
  status: "complete",
  content,
  parentToolCallId,
});

test("an empty tool-call assistant row is not a settled parent reply", () => {
  // Real persisted snapshot taken between the tool row and the final reply.
  const snapshot = [
    userRow("S4:SEC_V1_AFTER_DROP_V2 verify pinned 1.0.0 continues sending"),
    toolCallRow(),
    toolRow("call_e2e_69"),
    toolCallRow(),
  ];
  assert.equal(hasSettledParent(snapshot), false);
});

test("the final text assistant row settles the parent turn", () => {
  const snapshot = [
    userRow("S4:SEC_V1_AFTER_DROP_V2 verify pinned 1.0.0 continues sending"),
    toolCallRow(),
    toolRow("call_e2e_69"),
    toolCallRow(),
    finalRow("SecOps v1.0.0 pinned exact execution after dropV2 verified. SEC-V1-OK"),
  ];
  assert.equal(hasSettledParent(snapshot), true);
});

test("a structured error row still settles the turn with empty content", () => {
  const snapshot = [
    userRow("TIER4:RELEASE_BLOCKED attempt emergency release during freeze"),
    errorRow(),
  ];
  assert.equal(hasSettledParent(snapshot), true);
});

test("a streaming assistant row never settles the turn", () => {
  const snapshot = [userRow("prompt"), streamingRow()];
  assert.equal(hasSettledParent(snapshot), false);
});

test("subagent rows never decide the parent settlement", () => {
  const withFinalParent = [
    userRow("prompt"),
    finalRow("parent final reply"),
    subagentRow("task_a"),
  ];
  assert.equal(hasSettledParent(withFinalParent), true);
  const withMidParent = [
    userRow("prompt"),
    toolCallRow(),
    subagentRow("task_a", "subagent reply"),
  ];
  assert.equal(hasSettledParent(withMidParent), false);
});

test("assistant rows that carry tool output metadata are not final replies", () => {
  const snapshot = [
    userRow("prompt"),
    { role: "assistant", status: "complete", content: "", toolName: "Task" },
  ];
  assert.equal(hasSettledParent(snapshot), false);
});
