import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  assistantTurnContent, assistantTurnMessages, assistantTurnUsage,
  assistantTurnResponseDuration, assistantTurnResponseOutputTokens,
  assistantTurnResponseOutputIsEstimated, assistantTurnTools,
  buildTranscriptEntries,
} = await import("../src/lib/assistant-turns.ts");
const { getAssistantTurnSummary, getAssistantTurnContent, messageContentFacts, reuseReferences } = await import("../src/lib/transcript-summary.ts");
const { summarizeModelCalls } = await import("@pi-desktop/shared");
const { processContainsMessage, projectTurnProcess } = await import("../src/lib/turn-process.ts");
const { activitySummary, visibleActivityItems } = await import("../src/lib/activity-summary.ts");
const { cachedActivitySummary, cachedVisibleActivityItems, cachedVisibleProcessSteps, activityTimingInputs } = await import("../src/lib/transcript-activity-summary.ts");
const { collectDelegationStatuses, collectDelegationTimings, delegationTimingBounds } = await import("../src/lib/subagent-topology.ts");
const { reconcileRenderBlocks, TRANSCRIPT_RENDER_BLOCK_SIZE } = await import("../src/features/chat/transcript/render-blocks.ts");

const message = (id, content, extra = {}) => ({
  id, role: "assistant", content, createdAt: "2026-09-17T00:00:00.000Z", ...extra,
});
const entry = (messages) => ({ kind: "assistant-turn", id: "turn", parts: messages.map((message) => ({ kind: "message", message })) });

const commentarySignature = JSON.stringify({ v: 1, id: "msg_progress", phase: "commentary" });
const textBlock = (text, signature) => ({ type: "text", length: text.length, signature });

test("Responses commentary alone is progress, not thinking, an answer or an action target", () => {
  const content = "Checking the files 🔍.";
  const providerReplay = { version: 1, blocks: [textBlock(content, commentarySignature)] };
  for (const extra of [{ status: "streaming" }, { status: "complete" },
    { status: "error", error: { code: "INTERNAL", message: "Offline" } },
    { status: "complete", outputTruncated: true }]) {
    const row = message("reply", content, { providerReplay, ...extra });
    const [turn] = buildTranscriptEntries([row]).entries;
    const summary = getAssistantTurnSummary(turn);
    assert.deepEqual(summary.process.map((part) => [part.kind, part.message.content]), [["message", content]]);
    assert.ok(processContainsMessage(summary.process, row.id));
    assert.equal(cachedVisibleProcessSteps(summary.process, true, row.status === "streaming"), 1);
    assert.deepEqual(summary.responses.map(({ message }) => [message.content, message.error, message.outputTruncated]),
      row.error || row.outputTruncated ? [["", row.error, row.outputTruncated]] : []);
    assert.equal(summary.hasContent, false);
    assert.equal(summary.actionMessage, undefined);
    assert.equal(getAssistantTurnContent(turn), "");
    assert.equal(assistantTurnContent(turn), "");
  }
});

test("signed Responses blocks do not enter the raw reply or duplicate its metrics", () => {
  const intro = message("intro", "Unmarked earlier text.");
  const progress = "Looking up references.";
  const second = "Checking the result.";
  const raw = `**A 🔍${progress} and ${second}B**`;
  const reply = "**A 🔍 and B**";
  const row = message("reply", raw, {
    status: "complete", thinking: "Why", responseDurationMs: 17,
    usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    providerReplay: { version: 1, blocks: [
      textBlock("**A 🔍"), textBlock(progress, commentarySignature),
      { type: "thinking", length: 3, signature: commentarySignature },
      textBlock(" and ", "opaque-provider-signature"), textBlock(second, commentarySignature),
      textBlock("B**", JSON.stringify({ v: 1, id: "msg_final", phase: "final_answer" })),
    ] },
  });
  const [turn] = buildTranscriptEntries([intro, row]).entries;
  const { process, responses } = projectTurnProcess(turn);
  assert.deepEqual(process.filter((part) => part.kind === "message").map((part) => part.message.content), [intro.content, progress, second]);
  assert.deepEqual(responses.map((part) => part.message.content), [reply]);
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.activityItems.map((item) => item.kind), ["thinking"]);
  assert.equal(summary.actionMessage.id, row.id);
  assert.equal(summary.actionMessage.content, reply);
  assert.deepEqual(summary.usage, row.usage);
  assert.equal(summary.responseDurationMs, 17);
  assert.equal(summary.responseOutputTokens, 2);
  assert.equal(getAssistantTurnContent(turn), `${intro.content}\n\n${reply}`);
  assert.equal(assistantTurnContent(turn), `${intro.content}\n\n${reply}`);
  assert.equal(row.content, raw);
});

test("unknown signatures and unusable Responses replay offsets leave the original row intact", () => {
  const content = "Checking. Answer.";
  const marked = textBlock("Checking.", commentarySignature);
  const rest = textBlock(" Answer.");
  const invalidBlocks = [
    null, [marked], [marked, { ...rest, length: rest.length + 1 }],
    [marked, null, rest], [marked, { type: "unknown", length: 0 }, rest],
    [marked, { ...rest, length: -1 }], [marked, { ...rest, length: 1.5 }],
    [marked, { ...rest, length: String(rest.length) }],
    [marked, { type: "thinking" }, rest], [marked, { ...rest, signature: 42 }],
  ];
  const replays = [
    undefined, { version: 2, blocks: [marked, rest] },
    ...invalidBlocks.map((blocks) => ({ version: 1, blocks })),
    ...[undefined, "msg_legacy", "{", '{"v":2,"id":"m","phase":"commentary"}', '{"v":1,"phase":"commentary"}']
      .map((signature) => ({ version: 1, blocks: [textBlock(content, signature)] })),
  ];
  for (const providerReplay of replays) {
    const row = message("reply", content, { providerReplay });
    const turn = entry([row]);
    const summary = getAssistantTurnSummary(turn);
    assert.deepEqual(summary.process, []);
    assert.equal(summary.responses[0].message, row);
    assert.equal(summary.actionMessage, row);
    assert.equal(getAssistantTurnContent(turn), content);
  }
});

test("tail text updates do not read historical assistant content", () => {
  let reads = 0;
  const old = Array.from({ length: 1024 }, (_, index) => ({
    ...message(`old-${index}`, ""),
    get content() { reads += 1; return `progress ${index}`; },
  }));
  const first = entry([...old, message("tail", "a", { status: "streaming" })]);
  getAssistantTurnSummary(first);
  reads = 0;
  const second = { ...first, parts: [...first.parts.slice(0, -1), { kind: "message", message: message("tail", "ab", { status: "streaming" }) }] };
  assert.equal(getAssistantTurnSummary(second).hasContent, true);
  assert.equal(reads, 0);
  assert.equal(getAssistantTurnContent(second), [...old.map((_, index) => `progress ${index}`), "ab"].join("\n\n"));
  assert.equal(reads, 0, "copy uses cached per-message text");
});

test("thinking-only intermediate replies keep their usage in the turn totals", () => {
  const call = (reason, outputTokens) => ({
    operationId: `op-${outputTokens}`,
    aggregation: "operation",
    inputTokens: 10,
    outputTokens,
    totalTokens: 10 + outputTokens,
    modelCall: { durationMs: 1000, firstTokenMs: 100, stopReason: reason },
  });
  const { entries } = buildTranscriptEntries([
    message("user", "Investigate", { role: "user" }),
    message("step-1", "", { thinking: "Look first", usage: call("toolUse", 1), status: "complete", responseDurationMs: 1000, responseOutputTokens: 1 }),
    message("call-1", "", { role: "tool", toolName: "Read", toolCallId: "c1" }),
    message("step-2", "", { thinking: "Look again", usage: call("toolUse", 2), status: "complete", responseDurationMs: 1000, responseOutputTokens: 2 }),
    message("call-2", "", { role: "tool", toolName: "Read", toolCallId: "c2" }),
    message("answer", "Done", { usage: call("stop", 3), status: "complete", responseDurationMs: 1000, responseOutputTokens: 3 }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  // Only the answer has prose; the two reasoning-only steps are activity rows.
  assert.deepEqual(summary.messages.map((row) => row.id), ["answer"]);
  assert.equal(summary.usage?.outputTokens, 6);
  assert.equal(summary.usage?.inputTokens, 30);
  assert.equal(summary.responseOutputTokens, 6);
  assert.equal(summary.responseDurationMs, 3000);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 6);
  assert.equal(assistantTurnResponseOutputTokens(turn), 6);
  assert.equal(assistantTurnResponseDuration(turn), 3000);
  const calls = summarizeModelCalls(summary.usage);
  assert.equal(calls?.count, 3);
  assert.equal(calls?.complete, true);
  assert.deepEqual(Object.fromEntries(calls.reasons), { toolUse: 2, stop: 1 });
  assert.equal(calls.latency?.count, 3);
  assert.equal(calls.latency?.earliest, 100);
  assert.equal(summary.metaMessage?.id, "answer");
});

test("one assistant message spanning thinking and prose is counted once", () => {
  const usage = { operationId: "op-1", aggregation: "operation", inputTokens: 4, outputTokens: 5, totalTokens: 9 };
  const { entries } = buildTranscriptEntries([
    message("user", "Answer", { role: "user" }),
    message("reply", "Written", { thinking: "Reasoned", usage, status: "complete" }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 5);
  assert.equal(summary.responseOutputTokens, 5);
});

test("a turn with only reasoning rows still exposes its turn meta", () => {
  const usage = {
    operationId: "op-only",
    aggregation: "operation",
    inputTokens: 3,
    outputTokens: 4,
    totalTokens: 7,
    modelCall: { durationMs: 500, firstTokenMs: 120, stopReason: "stop" },
  };
  const { entries } = buildTranscriptEntries([
    message("user", "Think it over", { role: "user" }),
    message("think-only", "", { thinking: "Reasoning", usage, modelId: "model-a", status: "complete" }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.messages, []);
  assert.equal(summary.metaMessage?.id, "think-only");
  assert.equal(summary.latestUsageMessage?.id, "think-only");
  assert.equal(summary.usage?.outputTokens, 4);
});

test("hosted search rounds count one message once and tool rows stay out of turn usage", () => {
  const usage = { operationId: "op-search", aggregation: "operation", inputTokens: 5, outputTokens: 6, totalTokens: 11 };
  const toolUsage = { operationId: "op-tool", aggregation: "operation", inputTokens: 900, outputTokens: 900, totalTokens: 1800 };
  const { entries } = buildTranscriptEntries([
    message("user", "Search", { role: "user" }),
    message("search", "", {
      hostedSearch: { rounds: [{ id: "a", status: "completed" }, { id: "b", status: "completed" }] },
      usage, responseDurationMs: 400, status: "complete",
    }),
    message("tool", "", { role: "tool", toolName: "Bash", toolCallId: "t1", usage: toolUsage }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.activityItems.filter((item) => item.kind === "hostedSearch").length, 2);
  assert.equal(summary.usage?.outputTokens, 6);
  assert.equal(summary.usage?.inputTokens, 5);
  assert.equal(summary.responseOutputTokens, 6);
  assert.equal(summary.responseDurationMs, 400);
});

test("streaming reasoning-only rows stay out of the settled usage totals", () => {
  const settled = { operationId: "op-done", aggregation: "operation", inputTokens: 2, outputTokens: 3, totalTokens: 5 };
  const live = { operationId: "op-live", aggregation: "operation", inputTokens: 7, outputTokens: 8, totalTokens: 15 };
  const { entries } = buildTranscriptEntries([
    message("user", "Answer", { role: "user" }),
    message("answer", "Done", { usage: settled, status: "complete", responseDurationMs: 1_000, responseOutputTokens: 3 }),
    message("live", "", { thinking: "Still reasoning", usage: live, status: "streaming", responseDurationMs: 5_000, responseOutputTokens: 8 }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 3);
  assert.equal(summary.responseOutputTokens, 3);
  assert.equal(summary.responseDurationMs, 1_000);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 3);
  assert.equal(assistantTurnResponseOutputTokens(turn), 3);
  assert.equal(assistantTurnResponseDuration(turn), 1_000);
});

test("an activity-only streaming reply marks the turn as streaming", () => {
  const usage = { operationId: "op-live", aggregation: "operation", inputTokens: 1, outputTokens: 2, totalTokens: 3 };
  const { entries } = buildTranscriptEntries([
    message("user", "Go", { role: "user" }),
    message("live", "", { thinking: "Still reasoning", usage, status: "streaming" }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.messages, []);
  assert.equal(summary.streaming, true);
  assert.equal(summary.hasError, false);
});

test("an activity-only errored item marks the turn as errored", () => {
  const errored = message("failed", "", {
    thinking: "Tried", status: "error", error: { code: "INTERNAL", message: "offline" },
  });
  const turn = {
    kind: "assistant-turn",
    id: "turn",
    parts: [{ kind: "activity", items: [{ kind: "thinking", message: errored }] }],
  };
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.messages, []);
  assert.equal(summary.hasError, true);
});

test("a settled aborted reasoning-only row still counts in the turn totals", () => {
  const usage = { operationId: "op-aborted", aggregation: "operation", inputTokens: 2, outputTokens: 2, totalTokens: 4 };
  const { entries } = buildTranscriptEntries([
    message("user", "Stop midway", { role: "user" }),
    message("stopped", "", { thinking: "Cut short", usage, status: "aborted", responseDurationMs: 900, responseOutputTokens: 2 }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 2);
  assert.equal(summary.responseOutputTokens, 2);
  assert.equal(summary.responseDurationMs, 900);
});

test("a replaced copy of the same message id is counted once", () => {
  const usage = { operationId: "op-same", aggregation: "operation", inputTokens: 4, outputTokens: 5, totalTokens: 9 };
  const original = message("same", "", { thinking: "Reasoned", usage, status: "complete", responseDurationMs: 700, responseOutputTokens: 5 });
  const turn = {
    kind: "assistant-turn",
    id: "turn",
    parts: [
      { kind: "activity", items: [{ kind: "thinking", message: original }] },
      { kind: "message", message: { ...original } },
    ],
  };
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 5);
  assert.equal(summary.responseOutputTokens, 5);
  assert.equal(summary.responseDurationMs, 700);
  assert.equal(assistantTurnUsage(turn).outputTokens, 5);
});

test("delegate and nested usage stays out of the parent turn totals", () => {
  const parentUsage = { operationId: "op-parent", aggregation: "operation", inputTokens: 2, outputTokens: 3, totalTokens: 5 };
  const childUsage = { operationId: "op-child", aggregation: "operation", inputTokens: 90, outputTokens: 80, totalTokens: 170 };
  const nestedUsage = { operationId: "op-nested", aggregation: "operation", inputTokens: 40, outputTokens: 30, totalTokens: 70 };
  const turn = {
    kind: "assistant-turn",
    id: "turn",
    parts: [
      {
        kind: "activity",
        items: [{
          kind: "tool",
          message: message("task", "", { role: "tool", toolName: "Task", toolCallId: "t1" }),
          delegate: {
            items: [{
              kind: "answer",
              message: message("child", "delegated", { usage: childUsage, responseDurationMs: 2_000, responseOutputTokens: 80 }),
            }],
          },
        }],
      },
      {
        kind: "activity",
        items: [{ kind: "thinking", message: message("step", "", { thinking: "Reason", usage: parentUsage, responseDurationMs: 500, responseOutputTokens: 3 }) }],
      },
      {
        kind: "activity",
        items: [{
          kind: "thinking",
          message: message("nested-think", "", {
            thinking: "Nested", nestedParentToolCallId: "delegate", usage: nestedUsage, responseDurationMs: 700, responseOutputTokens: 30,
          }),
        }],
      },
      {
        kind: "activity",
        items: [{
          kind: "tool",
          message: message("script", "", { role: "tool", toolName: "codemode", toolCallId: "t2" }),
          nested: [message("nested-reply", "", { usage: nestedUsage })],
        }],
      },
    ],
  };
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 3);
  assert.equal(summary.usage?.inputTokens, 2);
  assert.equal(summary.responseOutputTokens, 3);
  assert.equal(summary.responseDurationMs, 500);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 3);
  assert.equal(assistantTurnResponseDuration(turn), 500);
  assert.equal(assistantTurnResponseOutputTokens(turn), 3);
});

test("hidden assistant rows with usage still feed the turn totals", () => {
  const call = (id, output) => ({
    operationId: id, aggregation: "operation", inputTokens: 10, outputTokens: output, totalTokens: 10 + output,
    modelCall: { durationMs: 400, firstTokenMs: 90, stopReason: "toolUse" },
  });
  const { entries, visible } = buildTranscriptEntries([
    message("user", "Run", { role: "user" }),
    // Invisible: only the replay placeholder as thinking, empty prose, no error.
    message("hidden", "", {
      thinking: "[reasoning not retained for this turn]",
      usage: call("op-hidden", 40), status: "complete", responseDurationMs: 900, responseOutputTokens: 40,
    }),
    message("call", "", { role: "tool", toolName: "Read", toolCallId: "c1" }),
    message("answer", "Done", { usage: call("op-answer", 5), status: "complete", responseDurationMs: 300, responseOutputTokens: 5 }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  // Rendering is unchanged: the hidden row stays out of the visible rows, the
  // rendered message list, and the process parts.
  assert.deepEqual(visible.map((row) => row.id), ["user", "call", "answer"]);
  assert.deepEqual(summary.messages.map((row) => row.id), ["answer"]);
  assert.deepEqual(summary.process.flatMap((part) => part.kind === "activity" ? part.items.map((item) => item.message.id) : [part.message.id]), ["call"]);
  assert.equal(summary.actionMessage?.id, "answer");
  // The model call is still accounted for, once.
  assert.equal(summary.usage?.outputTokens, 45);
  assert.equal(summary.usage?.inputTokens, 20);
  assert.equal(summary.responseOutputTokens, 45);
  assert.equal(summary.responseDurationMs, 1_200);
  const calls = summarizeModelCalls(summary.usage);
  assert.equal(calls?.count, 2);
  assert.equal(calls?.complete, true);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 45);
  assert.equal(assistantTurnResponseDuration(turn), 1_200);
  assert.equal(assistantTurnResponseOutputTokens(turn), 45);
  // The answer stays the answer even when the turn ends on a carrier part.
  assert.equal(summary.responses.map((part) => part.message.id).at(-1), "answer");
});

test("a hidden metric row between tool rows does not split their activity group", () => {
  const usage = { operationId: "op-hidden", aggregation: "operation", inputTokens: 4, outputTokens: 6, totalTokens: 10 };
  const { entries } = buildTranscriptEntries([
    message("user", "Go", { role: "user" }),
    message("t1", "", { role: "tool", toolName: "Read", toolCallId: "c1" }),
    message("hidden", "", { usage, status: "complete", responseDurationMs: 200, responseOutputTokens: 6 }),
    message("t2", "", { role: "tool", toolName: "Grep", toolCallId: "c2" }),
    message("answer", "Done"),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const activities = turn.parts.filter((part) => part.kind === "activity");
  assert.equal(activities.length, 1, "the hidden row is not a boundary between activity rows");
  assert.deepEqual(activities[0].items.map((item) => item.message.id), ["t1", "t2"]);
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 6);
  assert.equal(summary.responseOutputTokens, 6);
  assert.equal(summary.process.length, 1, "no hidden carrier leaks into the rendered process");
});

test("a turn with only hidden metric rows creates no transcript row", () => {
  const usage = { operationId: "op-hidden", aggregation: "operation", inputTokens: 2, outputTokens: 3, totalTokens: 5 };
  const { entries, visible } = buildTranscriptEntries([
    message("user", "Ask", { role: "user" }),
    message("hidden", "", { usage, status: "complete", responseDurationMs: 150, responseOutputTokens: 3 }),
  ]);
  assert.deepEqual(entries.map((entry) => entry.kind), ["message"]);
  assert.deepEqual(visible.map((row) => row.id), ["user"]);
});

test("a hidden reply after the answer keeps the answer and still counts", () => {
  const call = (id, output) => ({
    operationId: id, aggregation: "operation", inputTokens: 4, outputTokens: output, totalTokens: 4 + output,
    modelCall: { durationMs: 300, firstTokenMs: 80, stopReason: "stop" },
  });
  const { entries, visible } = buildTranscriptEntries([
    message("user", "Run", { role: "user" }),
    message("call", "", { role: "tool", toolName: "Read", toolCallId: "c1" }),
    message("answer", "Done", { usage: call("op-answer", 5), status: "complete", responseDurationMs: 400, responseOutputTokens: 5 }),
    message("hidden-tail", "", {
      thinking: "[reasoning not retained for this turn]",
      usage: call("op-tail", 7), status: "complete", responseDurationMs: 900, responseOutputTokens: 7, modelId: "model-tail",
    }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  assert.equal(turn.parts.at(-1).kind, "metrics");
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.messages.map((row) => row.id), ["answer"]);
  assert.deepEqual(summary.responses.map((part) => part.message.id), ["answer"], "the answer stays below the process");
  assert.deepEqual(
    summary.process.flatMap((part) => part.kind === "activity" ? part.items.map((item) => item.message.id) : []),
    ["call"],
  );
  assert.equal(summary.actionMessage?.id, "answer");
  assert.equal(summary.metaMessage?.id, "hidden-tail");
  assert.equal(summary.modelMessage?.id, "hidden-tail");
  assert.equal(summary.usage?.outputTokens, 12);
  assert.equal(summary.responseOutputTokens, 12);
  assert.equal(summary.responseDurationMs, 1_300);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 12);
  assert.equal(assistantTurnResponseOutputTokens(turn), 12);
  assert.equal(assistantTurnResponseDuration(turn), 1_300);
  assert.deepEqual(visible.map((row) => row.id), ["user", "call", "answer"]);
});

test("a hidden reply that settles without a model id keeps the visible model badge", () => {
  const usage = (output) => ({
    operationId: "op-" + output, aggregation: "operation", inputTokens: 2, outputTokens: output, totalTokens: 2 + output,
  });
  const { entries } = buildTranscriptEntries([
    message("user", "Answer", { role: "user" }),
    message("answer", "Done", { usage: usage(3), status: "complete", modelId: "model-a", responseDurationMs: 200 }),
    message("hidden", "", { usage: usage(4), status: "complete", responseDurationMs: 500, responseOutputTokens: 4 }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.latestUsageMessage?.id, "hidden");
  assert.equal(summary.metaMessage?.id, "hidden");
  assert.equal(summary.modelMessage?.id, "answer", "the badge keeps the newest message that names a model");
  assert.equal(summary.usage?.outputTokens, 7);
});

test("a hidden streaming row and a hidden row without usage stay out of the turn", () => {
  const usage = (id, output) => ({
    operationId: id, aggregation: "operation", inputTokens: 5, outputTokens: output, totalTokens: 5 + output,
  });
  const { entries } = buildTranscriptEntries([
    message("user", "Go", { role: "user" }),
    message("answer", "Done", {
      usage: usage("op-answer", 2), status: "complete", responseDurationMs: 100, responseOutputTokens: 2,
    }),
    message("hidden-streaming", "", {
      thinking: "[reasoning not retained for this turn]",
      usage: usage("op-live", 6), status: "streaming", responseDurationMs: 700, responseOutputTokens: 6,
    }),
    message("hidden-empty", "", { thinking: "[reasoning not retained for this turn]", status: "complete" }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  assert.deepEqual(turn.parts.map((part) => part.kind), ["message"], "neither hidden row becomes a carrier");
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 2);
  assert.equal(summary.responseOutputTokens, 2);
  assert.equal(summary.responseDurationMs, 100);
  assert.equal(summary.streaming, false);
});

test("an activity group keeps its endedAt across a hidden carrier", () => {
  const usage = { operationId: "op-mid", aggregation: "operation", inputTokens: 1, outputTokens: 2, totalTokens: 3 };
  const { entries } = buildTranscriptEntries([
    message("user", "Go", { role: "user" }),
    message("call", "", { role: "tool", toolName: "Read", toolCallId: "c1", createdAt: "2026-09-17T00:00:00.000Z" }),
    message("hidden-mid", "", {
      usage, status: "complete", responseDurationMs: 200, responseOutputTokens: 2, createdAt: "2026-09-17T00:00:01.000Z",
    }),
    message("answer", "Done", { createdAt: "2026-09-17T00:00:03.000Z" }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  const activity = turn.parts.find((part) => part.kind === "activity");
  assert.equal(activity?.endedAt, "2026-09-17T00:00:03.000Z", "the carrier does not hide the answer timestamp");
});

test("a compaction anchored on a hidden carrier still lands in transcript order", () => {
  const usage = { operationId: "op-mid", aggregation: "operation", inputTokens: 1, outputTokens: 2, totalTokens: 3 };
  const marks = [{
    id: "mark-1", throughMessageId: "hidden-mid", generation: 1, summaryTokens: 900, summarized: true,
    fallback: false, createdAt: "2026-09-17T00:00:02.000Z", modelId: "model-a", providerId: "provider-a",
  }];
  const { entries } = buildTranscriptEntries([
    message("user", "Go", { role: "user" }),
    message("call", "", { role: "tool", toolName: "Read", toolCallId: "c1" }),
    message("hidden-mid", "", { usage, status: "complete", responseDurationMs: 200, responseOutputTokens: 2 }),
    message("answer", "Done"),
  ], marks);
  assert.deepEqual(entries.map((entry) => entry.kind), ["message", "assistant-turn", "compaction", "assistant-turn"]);
});

test("cached turn aggregates and process topology match legacy helpers", () => {
  const fixtures = [
    [],
    [message("blank", " \n ")],
    [message("partial", " Part ", { status: "aborted" })],
    [message("a", " A ", { modelId: "model-a", usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7, cacheReadTokens: 0 }, responseDurationMs: 1200 }),
      message("b", " B ", { responseOutputTokens: 8, responseDurationMs: 400 }),
      message("c", " C ", { usage: { inputTokens: 8, outputTokens: 0, totalTokens: 8, cacheWriteTokens: 2, reasoningTokens: 6 }, responseOutputTokens: 9, responseDurationMs: -1 })],
    [message("a", " text ", { responseDurationMs: Infinity, responseOutputTokens: NaN }),
      message("error", "", { error: { code: "INTERNAL", message: "failed" } })],
  ];
  for (const messages of fixtures) {
    const turn = entry(messages);
    const summary = getAssistantTurnSummary(turn);
    assert.equal(getAssistantTurnSummary(turn), summary);
    assert.equal(getAssistantTurnSummary({ ...turn }), summary);
    assert.deepEqual(summary.messages, assistantTurnMessages(turn));
    assert.deepEqual(summary.tools, assistantTurnTools(turn));
    assert.deepEqual(summary.usage, assistantTurnUsage(turn));
    assert.equal(summary.responseDurationMs, assistantTurnResponseDuration(turn));
    assert.equal(summary.responseOutputTokens, assistantTurnResponseOutputTokens(turn));
    assert.equal(summary.responseOutputEstimated, assistantTurnResponseOutputIsEstimated(turn));
    assert.equal(summary.actionMessage, [...messages].reverse().find((m) => m.content.trim()));
    assert.equal(summary.metaMessage, [...messages].reverse().find((m) => m.modelId || m.usage || m.responseDurationMs || m.responseOutputTokens));
    assert.equal(summary.latestUsageMessage, [...messages].reverse().find((m) => m.usage));
    assert.equal(summary.hasError, messages.some((m) => Boolean(m.error)));
    assert.equal(summary.streaming, messages.some((m) => m.status === "streaming"));
    assert.deepEqual({ process: summary.process, responses: summary.responses }, projectTurnProcess(turn));
    assert.equal(getAssistantTurnContent(turn), assistantTurnContent(turn));
  }
});

test("same-id replacements and deferred older snapshots never share mutable facts", () => {
  const first = entry([message("same", "before", { status: "streaming" })]);
  const second = entry([message("same", "after", { status: "complete", responseOutputTokens: 10 })]);
  assert.equal(messageContentFacts(first.parts[0].message).trimmedContent, "before");
  assert.equal(getAssistantTurnContent(first), "before");
  assert.equal(getAssistantTurnContent(second), "after");
  assert.equal(getAssistantTurnSummary(second).streaming, false);
  assert.equal(getAssistantTurnSummary(first).streaming, true);
  assert.equal(getAssistantTurnContent(first), "before");
});

test("giant group summary/visibility updates never reread historical tool payloads or thinking content", () => {
  let reads = 0;
  const old = Array.from({ length: 1024 }, (_, index) => index % 2 ? {
    kind: "thinking", message: { ...message(`think-${index}`, "", { thinking: "reasoning", status: "streaming" }),
      get content() { reads += 1; return ""; } },
  } : {
    kind: "tool", message: { ...message(`tool-${index}`, "", { role: "tool", toolName: "Bash", toolStatus: "success" }),
      get content() { reads += 1; return ""; },
      get toolResult() { reads += 1; return { details: { exitCode: 0 } }; } },
  });
  const first = [...old, { kind: "thinking", message: message("tail", "", { thinking: "a", status: "streaming" }) }];
  cachedActivitySummary(first);
  cachedVisibleActivityItems(first, true, true);
  cachedVisibleProcessSteps([{ kind: "activity", items: first }], true, true);
  reads = 0;
  const second = [...old, { kind: "thinking", message: message("tail", "", { thinking: "ab", status: "streaming" }) }];
  assert.equal(cachedActivitySummary(second).tools, 512);
  assert.equal(cachedVisibleActivityItems(second, true, true).length, 513);
  assert.equal(cachedVisibleProcessSteps([{ kind: "activity", items: second }], true, true), 513);
  assert.equal(reads, 0);
});

test("activity summary and compact visibility preserve error, search and thinking semantics", () => {
  const items = [
    { kind: "tool", message: message("bash", "", { toolName: "Bash", toolResult: { details: { exitCode: 1 } } }) },
    { kind: "tool", message: message("denied", "", { toolName: "Read", toolStatus: "denied" }) },
    { kind: "thinking", message: message("think", "", { thinking: "reason", status: "streaming" }) },
    { kind: "thinking", message: message("answer", "answer", { thinking: "reason", status: "streaming" }) },
    { kind: "hostedSearch", message: message("search", ""), round: { id: "r", status: "failed" } },
  ];
  for (const subset of [[], items, items.slice(0, 1), items.slice(2, 4), items.slice(4)]) {
    const cached = cachedActivitySummary(subset);
    const legacy = activitySummary(subset);
    // The cached summary is the production path; the legacy helper still owns
    // the row counts it always reported, and nothing else is shared any more.
    assert.equal(cached.tools, legacy.tools);
    assert.equal(cached.thinking, legacy.thinking);
    for (const compact of [false, true]) for (const active of [false, true]) {
      assert.deepEqual(cachedVisibleActivityItems(subset, compact, active),
        visibleActivityItems(subset, compact, false).concat(
          compact && active && visibleActivityItems(subset.slice(-1), true, true)[0]?.kind === "thinking"
            ? subset.slice(-1) : [],
        ));
      const parts = [{ kind: "activity", items: subset }, { kind: "message", message: message("progress", "progress") }];
      assert.equal(
        cachedVisibleProcessSteps(parts, compact, active),
        1 + cachedVisibleActivityItems(subset, compact, false).length,
      );
    }
  }
});

test("text and delegate-child changes keep tool inputs stable; cross-part TaskWait status/timing updates still propagate", () => {
  const task = { kind: "tool", message: message("task", "", { role: "tool", toolName: "Task", toolResult: { details: { delegationId: "d", status: "running", startedAt: 1000 } } }) };
  const wait = { kind: "tool", message: message("wait", "", { role: "tool", toolName: "TaskWait", toolResult: { details: { delegations: [{ delegationId: "d", status: "running", startedAt: 1000 }] } } }) };
  const first = { kind: "assistant-turn", id: "turn", parts: [
    { kind: "activity", items: [task] }, { kind: "message", message: message("progress", "wait") },
    { kind: "activity", items: [wait] },
  ] };
  const tools = getAssistantTurnSummary(first).tools;
  const textChanged = { ...first, parts: [first.parts[0], { kind: "message", message: message("progress", "waiting") }, first.parts[2]] };
  assert.equal(reuseReferences(tools, getAssistantTurnSummary(textChanged).tools), tools);
  const childChanged = { ...first, parts: [{ kind: "activity", items: [{ ...task, delegate: { items: [{ kind: "answer", message: message("child", "answer") }] } }] }, ...first.parts.slice(1)] };
  assert.equal(reuseReferences(tools, getAssistantTurnSummary(childChanged).tools), tools);
  const settledWait = { ...wait, message: { ...wait.message, toolResult: { details: { delegations: [{ delegationId: "d", status: "failed", startedAt: 1000, completedAt: 6000 }] } } } };
  const settled = { ...first, parts: [...first.parts.slice(0, -1), { kind: "activity", items: [settledWait] }] };
  assert.notEqual(reuseReferences(tools, getAssistantTurnSummary(settled).tools), tools);
  const inputs = getAssistantTurnSummary(settled).toolItems;
  const statuses = collectDelegationStatuses(inputs, { turnLive: true });
  const timings = collectDelegationTimings(inputs);
  assert.equal(statuses.get("d"), "failed");
  assert.deepEqual(delegationTimingBounds([task], timings), { startedAt: 1000, completedAt: 6000 });
  assert.equal(cachedActivitySummary([task]).tools, 1);
  assert.deepEqual(
    cachedActivitySummary([task]).buckets.filter((bucket) => bucket.count > 0),
    [{ id: "delegate", count: 1 }],
  );
  assert.equal(collectDelegationStatuses(getAssistantTurnSummary(first).toolItems, { turnLive: false }).get("d"), "aborted");
});

test("script activity counts the actual operations without double counting the wrapper", () => {
  const script = { kind: "tool", message: message("parent", "", { toolName: "codemode" }), nested: [
    message("one", "", { toolName: "Read" }), message("two", "", { toolName: "Read" }), message("three", "", { toolName: "Write" }),
  ] };
  const result = cachedActivitySummary([script]);
  assert.equal(result.tools, 3);
  assert.deepEqual(result.buckets.filter(bucket => bucket.count), [{ id: "read", count: 2 }, { id: "write", count: 1 }]);
});

test("cached activity timing exactly preserves invalid timestamps and fallback durations", () => {
  const sets = [[], [message("a", "")], [message("bad", "", { createdAt: "invalid", toolDurationMs: 300 })],
    [message("epoch", "", { createdAt: "1970-01-01T00:00:00Z", toolDurationMs: -300 }), message("a", "", { toolCompletedAt: "2026-09-17T00:00:02Z" })]];
  for (const messages of sets) {
    const inputs = activityTimingInputs(messages.map((message) => ({ kind: "tool", message })));
    for (const startedAt of [1000, Date.parse("2026-09-17T00:00:00Z")]) {
      const legacy = Math.max(startedAt, ...messages.map((m) => Date.parse(m.toolCompletedAt || "") || (Date.parse(m.createdAt) || startedAt) + (m.toolDurationMs || 0)));
      assert.equal(Math.max(startedAt, inputs.recordedEnd, startedAt + inputs.missingStartDuration), legacy);
    }
  }
});


test("memo boundaries check scalar changes before identity and skip stable child scans", async () => {
  const { createServer } = await import("vite");
  const { fileURLToPath } = await import("node:url");
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { AssistantTurn, TranscriptHistory, TranscriptTail } = await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const { ActivityGroup, activityItemsEqual } = await server.ssrLoadModule("/src/features/chat/transcript/ActivityGroup.tsx");
    const noScan = (items) => new Proxy(items, { get(target, key, receiver) {
      if (key === "every" || key === "some") throw new Error("stable input was scanned");
      return Reflect.get(target, key, receiver);
    } });
    const stableInputs = noScan([message("stable", "text")]);
    assert.equal(reuseReferences(stableInputs, stableInputs), stableInputs);
    const item = { kind: "tool", message: message("tool", "", { toolName: "Read" }) };
    const part = { kind: "activity", items: noScan([item]) };
    const turn = { kind: "assistant-turn", id: "turn", anchorId: "anchor", parts: noScan([part]) };
    const props = { entry: turn, isActive: true };
    assert.equal(AssistantTurn.compare(props, { ...props }), true);
    assert.equal(AssistantTurn.compare(props, { ...props, isActive: false }), false);
    assert.equal(AssistantTurn.compare(props, { ...props, runtimeActivity: { phase: "starting", since: 0 } }), false);
    assert.equal(AssistantTurn.compare(props, { ...props, entry: { ...turn, anchorId: "new" } }), false);
    assert.equal(AssistantTurn.compare(props, { ...props, entry: { ...turn } }), true);
    assert.equal(AssistantTurn.compare({ ...props, entry: { ...turn, parts: [part] } }, { ...props, entry: { ...turn, parts: [part] } }), true);
    const history = { entries: noScan([turn]), isRunning: true };
    assert.equal(TranscriptHistory.compare(history, { ...history }), true);
    assert.equal(TranscriptHistory.compare(history, { ...history, isRunning: false }), false);
    const tail = { ...props, isRunning: true };
    assert.equal(TranscriptTail.compare(tail, { ...tail }), true);
    assert.equal(TranscriptTail.compare(tail, { ...tail, isRunning: false }), false);
    const group = { items: part.items, isActive: true };
    assert.equal(ActivityGroup.compare(group, { ...group }), true);
    assert.equal(ActivityGroup.compare(group, { ...group, isActive: false }), false);
    assert.equal(ActivityGroup.compare(group, { ...group, endedAt: "now" }), false);
    const opaque = new Proxy(item, { get() { throw new Error("stable item was inspected"); } });
    assert.equal(activityItemsEqual(opaque, opaque), true);
    const running = { kind: "tool", message: message("code", "", { toolName: "codemode" }), nested: [message("child", "")] };
    assert.equal(activityItemsEqual(running, { ...running, nested: [message("child", "done")] }), false);
    const taskItems = [{ ...item, message: { ...item.message, toolName: "Task" } }];
    const taskGroup = { ...group, items: taskItems, turnDelegationStatuses: new Map([["d", "running"]]) };
    assert.equal(ActivityGroup.compare(taskGroup, { ...taskGroup, turnDelegationStatuses: new Map([["d", "completed"]]) }), false);
    assert.equal(ActivityGroup.compare(taskGroup, { ...taskGroup, turnDelegationTimings: new Map([["d", { completedAt: 6000 }]]) }), false);
  } finally {
    await server.close();
  }
});

const keyOf = (item) => item.id;
test("giant turn/group blocks reconstruct at most one bounded tail block", () => {
  const items = Array.from({ length: 10784 }, (_, index) => ({ id: `row-${index}` }));
  const first = reconcileRenderBlocks(undefined, items, keyOf);
  const replacement = { id: items.at(-1).id };
  const second = reconcileRenderBlocks(first, [...items.slice(0, -1), replacement], keyOf);
  assert.equal(second.length, first.length);
  assert.deepEqual(second.map((b) => b.key), first.map((b) => b.key));
  const changed = second.filter((block, index) => block !== first[index]);
  assert.equal(changed.length, 1);
  assert.ok(changed[0].items.length <= TRANSCRIPT_RENDER_BLOCK_SIZE);
  assert.equal(reconcileRenderBlocks(second, [...items.slice(0, -1), replacement], keyOf), second);
});

test("ordering corrections never reuse a render-block key for disjoint segments", () => {
  const items = Array.from({ length: 128 }, (_, index) => ({ id: `r${index}` }));
  const first = reconcileRenderBlocks(undefined, items, keyOf);
  const reordered = [items[1], items[64], items[0], ...items.slice(2, 64), ...items.slice(65)];
  const second = reconcileRenderBlocks(first, reordered, keyOf);
  assert.deepEqual(second.flatMap((block) => block.items), reordered);
  assert.equal(new Set(second.map((block) => block.key)).size, second.length);
  assert.ok(second.every((block) => block.items.length <= TRANSCRIPT_RENDER_BLOCK_SIZE));
  assert.equal(reconcileRenderBlocks(second, reordered.slice(), keyOf), second);
});

test("prepend, same-id replacements, delete and append preserve existing block identities and ordering", () => {
  const items = Array.from({ length: 192 }, (_, index) => ({ id: `row-${index}` }));
  const first = reconcileRenderBlocks(undefined, items, keyOf);
  const prefix = [{ id: "prefix-a" }, { id: "prefix-b" }];
  const prepended = reconcileRenderBlocks(first, [...prefix, ...items], keyOf);
  assert.deepEqual(prepended.slice(1), first);
  first.forEach((block, index) => assert.equal(prepended[index + 1], block));
  const append = { id: "new-tail" };
  const appended = reconcileRenderBlocks(prepended, [...prefix, ...items, append], keyOf);
  prepended.forEach((block, index) => assert.equal(appended[index], block));
  const changed = [items[0], { id: items[1].id }, ...items.slice(2)];
  const replaced = reconcileRenderBlocks(first, changed, keyOf);
  assert.equal(replaced[0].key, first[0].key);
  assert.equal(replaced[1], first[1]);
  const removed = reconcileRenderBlocks(first, items.slice(1), keyOf);
  assert.equal(removed[0].key, first[0].key);
  assert.equal(removed[1], first[1]);
  for (const [blocks, expected] of [[prepended, [...prefix, ...items]], [appended, [...prefix, ...items, append]], [replaced, changed], [removed, items.slice(1)]]) {
    assert.deepEqual(blocks.flatMap((block) => block.items), expected);
    assert.equal(new Set(blocks.map((block) => block.key)).size, blocks.length);
    assert.ok(blocks.every((block) => block.items.length <= TRANSCRIPT_RENDER_BLOCK_SIZE));
  }
});
