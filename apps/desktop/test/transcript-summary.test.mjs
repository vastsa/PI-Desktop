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

test("filtered placeholder-thinking replies still count in turn usage and timing (#2999)", () => {
  const placeholder = "[reasoning not retained for this turn]";
  const call = (id, reason, outputTokens, durationMs) => ({
    operationId: id,
    aggregation: "operation",
    inputTokens: 100,
    outputTokens,
    totalTokens: 100 + outputTokens,
    modelCall: { durationMs, firstTokenMs: 100, stopReason: reason },
  });
  const { entries, visible } = buildTranscriptEntries([
    message("user", "Investigate", { role: "user" }),
    message("hidden-1", "", {
      thinking: placeholder,
      modelId: "model-a",
      usage: call("op-1", "toolUse", 331, 1234),
      responseDurationMs: 1234,
      status: "complete",
    }),
    message("call-1", "", { role: "tool", toolName: "Read", toolCallId: "c1" }),
    message("hidden-2", "", {
      thinking: placeholder,
      modelId: "model-a",
      usage: call("op-2", "toolUse", 169, 766),
      responseDurationMs: 766,
      status: "complete",
    }),
    message("call-2", "", { role: "tool", toolName: "Edit", toolCallId: "c2" }),
    message("answer", "Done", {
      modelId: "model-b",
      usage: call("op-3", "stop", 50, 500),
      responseDurationMs: 500,
      status: "complete",
    }),
  ]);
  assert.deepEqual(visible.map((row) => row.id), ["user", "call-1", "call-2", "answer"]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  assert.ok(turn);
  assert.equal(JSON.stringify(turn.parts).includes("hidden-1"), false);
  assert.equal(JSON.stringify(turn.parts).includes("hidden-2"), false);
  const summary = getAssistantTurnSummary(turn);
  assert.deepEqual(summary.messages.map((row) => row.id), ["answer"]);
  assert.equal(summary.usage?.outputTokens, 550);
  assert.equal(summary.usage?.inputTokens, 300);
  assert.equal(summary.responseOutputTokens, 550);
  assert.equal(summary.responseDurationMs, 2500);
  assert.equal(assistantTurnUsage(turn)?.outputTokens, 550);
  assert.equal(assistantTurnResponseOutputTokens(turn), 550);
  assert.equal(assistantTurnResponseDuration(turn), 2500);
  const calls = summarizeModelCalls(summary.usage);
  assert.equal(calls?.count, 3);
  assert.deepEqual(Object.fromEntries(calls.reasons), { toolUse: 2, stop: 1 });
  assert.equal(summary.metaMessage?.id, "answer");
  assert.equal(summary.latestUsageMessage?.id, "answer");
});

test("a turn with only filtered placeholder-thinking replies exposes turn meta and usage (#2999)", () => {
  const placeholder = "[reasoning not retained for this turn]";
  const usage = {
    operationId: "op-hidden-only",
    aggregation: "operation",
    inputTokens: 40,
    outputTokens: 331,
    totalTokens: 371,
    modelCall: { durationMs: 1234, firstTokenMs: 200, stopReason: "stop" },
  };
  const { entries, visible } = buildTranscriptEntries([
    message("user", "Run silently", { role: "user" }),
    message("hidden-only", "", {
      thinking: placeholder,
      modelId: "deepseek-v4.1-flash",
      usage,
      responseDurationMs: 1234,
      status: "complete",
    }),
  ]);
  assert.deepEqual(visible.map((row) => row.id), ["user"]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  assert.ok(turn);
  assert.deepEqual(turn.parts, []);
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.metaMessage?.id, "hidden-only");
  assert.equal(summary.latestUsageMessage?.id, "hidden-only");
  assert.equal(summary.usage?.outputTokens, 331);
  assert.equal(summary.responseDurationMs, 1234);
  assert.equal(summary.responseOutputTokens, 331);
});

test("empty placeholder replies without usage or timing stay omitted (#2999)", () => {
  const { entries, visible } = buildTranscriptEntries([
    message("user", "Hello", { role: "user" }),
    message("stub", "", {
      thinking: "[reasoning not retained for this turn]",
      modelId: "deepseek-v4.1-flash",
      status: "streaming",
    }),
  ]);
  assert.deepEqual(visible.map((row) => row.id), ["user"]);
  assert.equal(entries.filter((candidate) => candidate.kind === "assistant-turn").length, 0);
});

test("hidden replies preserve stream order for latest meta, gate streaming, and exclude nested rows (#2999)", () => {
  const placeholder = "[reasoning not retained for this turn]";
  const usage = (id, outputTokens) => ({
    operationId: id,
    aggregation: "operation",
    inputTokens: 10,
    outputTokens,
    totalTokens: 10 + outputTokens,
  });
  const { entries } = buildTranscriptEntries([
    message("user", "Work", { role: "user" }),
    message("answer", "First", {
      modelId: "model-first",
      usage: usage("op-1", 10),
      responseDurationMs: 400,
      status: "complete",
    }),
    message("tool", "", { role: "tool", toolName: "Read", toolCallId: "t1" }),
    message("hidden-child", "", {
      thinking: placeholder,
      parentToolCallId: "t1",
      usage: usage("op-child", 999),
      responseDurationMs: 9999,
      status: "complete",
    }),
    message("hidden-nested", "", {
      thinking: placeholder,
      nestedParentToolCallId: "t1",
      usage: usage("op-nested", 888),
      responseDurationMs: 8888,
      status: "complete",
    }),
    message("hidden-trailing", "", {
      thinking: placeholder,
      modelId: "model-last",
      usage: usage("op-2", 25),
      responseDurationMs: 600,
      status: "complete",
    }),
    message("hidden-streaming", "", {
      thinking: placeholder,
      usage: usage("op-live", 777),
      responseDurationMs: 7777,
      status: "streaming",
    }),
  ]);
  const turn = entries.find((candidate) => candidate.kind === "assistant-turn");
  assert.ok(turn);
  const summary = getAssistantTurnSummary(turn);
  assert.equal(summary.usage?.outputTokens, 35);
  assert.equal(summary.responseDurationMs, 1000);
  assert.equal(summary.responseOutputTokens, 35);
  assert.equal(summary.streaming, true);
  assert.equal(summary.metaMessage?.id, "hidden-streaming");
  assert.equal(summary.latestUsageMessage?.id, "hidden-streaming");
  // When only settled hidden rows exist, the trailing hidden row is the latest meta.
  const settledOnly = buildTranscriptEntries([
    message("user", "Work", { role: "user" }),
    message("answer", "First", { modelId: "model-first", usage: usage("op-1", 10), status: "complete" }),
    message("tool", "", { role: "tool", toolName: "Read", toolCallId: "t1" }),
    message("hidden-trailing", "", {
      thinking: placeholder,
      modelId: "model-last",
      usage: usage("op-2", 25),
      status: "complete",
    }),
  ]).entries.find((candidate) => candidate.kind === "assistant-turn");
  const settledSummary = getAssistantTurnSummary(settledOnly);
  assert.equal(settledSummary.metaMessage?.id, "hidden-trailing");
  assert.equal(settledSummary.latestUsageMessage?.id, "hidden-trailing");
  // Summary cache invalidates when modelMessages changes even if parts stays identical.
  const updatedHidden = {
    ...settledOnly.modelMessages[1],
    usage: usage("op-2", 40),
  };
  const updatedTurn = {
    ...settledOnly,
    modelMessages: [settledOnly.modelMessages[0], updatedHidden],
  };
  assert.equal(getAssistantTurnSummary({ ...settledOnly }), settledSummary);
  assert.equal(getAssistantTurnSummary(updatedTurn).usage?.outputTokens, 50);
  assert.equal(getAssistantTurnSummary(settledOnly).usage?.outputTokens, 35);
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
    const hiddenMsg = message("hidden", "", { usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
    const turnWithHidden = { ...turn, modelMessages: [hiddenMsg] };
    assert.equal(AssistantTurn.compare({ ...props, entry: turnWithHidden }, { ...props, entry: { ...turnWithHidden } }), true);
    assert.equal(AssistantTurn.compare({ ...props, entry: turnWithHidden }, { ...props, entry: { ...turnWithHidden, modelMessages: [{ ...hiddenMsg }] } }), false);
    assert.equal(AssistantTurn.compare(props, { ...props, entry: turnWithHidden }), false);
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
    // User-path render: a completed turn containing only a filtered placeholder-thinking
    // reply with usage still renders its model badge and turn usage capsule (#2999).
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createInstance } = await import("i18next");
    const { I18nextProvider } = await import("react-i18next");
    const { catalogs, flattenCatalog } = await import("@pi-desktop/i18n");
    const { SlotSessionProvider } = await server.ssrLoadModule("/src/plugins/renderer-slots/use-slots.tsx");
    const i18n = createInstance();
    await i18n.init({
      lng: "en",
      keySeparator: false,
      resources: { en: { translation: flattenCatalog(catalogs.en) } },
    });
    const hiddenOnlyEntries = buildTranscriptEntries([
      message("user", "Run", { role: "user" }),
      message("hidden-only", "", {
        thinking: "[reasoning not retained for this turn]",
        modelId: "deepseek-v4.1-flash",
        responseDurationMs: 1234,
        status: "complete",
        usage: {
          operationId: "op-render",
          aggregation: "operation",
          inputTokens: 100,
          outputTokens: 331,
          totalTokens: 431,
          modelCall: { durationMs: 1234, firstTokenMs: 120, stopReason: "stop" },
        },
      }),
    ]).entries;
    const hiddenOnlyTurn = hiddenOnlyEntries.find((candidate) => candidate.kind === "assistant-turn");
    const html = renderToStaticMarkup(createElement(
      I18nextProvider,
      { i18n },
      createElement(
        SlotSessionProvider,
        { sessionId: "fixture" },
        createElement(AssistantTurn, { entry: hiddenOnlyTurn, isActive: false }),
      ),
    ));
    assert.match(html, /message-meta-chip model/);
    assert.match(html, /deepseek-v4\.1-flash/);
    assert.match(html, /turn-usage-capsule/);
    assert.match(html, /431/);
    const activeHtml = renderToStaticMarkup(createElement(
      I18nextProvider,
      { i18n },
      createElement(
        SlotSessionProvider,
        { sessionId: "fixture" },
        createElement(AssistantTurn, { entry: hiddenOnlyTurn, isActive: true }),
      ),
    ));
    assert.equal(activeHtml, "");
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

test("a reply the turn outlived only through automatic completions stays outside the process (#3225)", async () => {
  const { subagentBatchCompletionMessage } = await import("../electron/main/runtime/background-continuations.ts");
  const rows = [
    message("ask", "Please review the project", { role: "user", turnId: "ask" }),
    message("think", "", { turnId: "root", thinking: "planning the review" }),
    message("task", "", { turnId: "root", role: "tool", toolCallId: "task", toolName: "Task",
      toolResult: { details: { delegationId: "d" } } }),
    message("answer", "Full project analysis report.", { turnId: "root" }),
    subagentBatchCompletionMessage("report", [{ delegationId: "d", originTurnId: "root", report: "review done" }], "root"),
    message("think2", "", { turnId: "report", thinking: "summarizing the report" }),
    message("supplement", "Brief summary of the subagent review.", { turnId: "report" }),
  ];
  const turns = buildTranscriptEntries(JSON.parse(JSON.stringify(rows))).entries.filter(entry => entry.kind === "assistant-turn");
  assert.equal(turns.length, 1);
  const { process, responses } = projectTurnProcess(turns[0]);
  assert.deepEqual(responses.map(part => part.message.id), ["answer", "supplement"]);
  assert.ok(process.every(part => part.kind === "activity"));
  // A reply followed by tool calls the model requested is still process narration.
  const working = [
    message("ask2", "Keep going", { role: "user", turnId: "ask2" }),
    message("narration", "Let me inspect the config first.", { turnId: "root2" }),
    message("read", "", { turnId: "root2", role: "tool", toolCallId: "read", toolName: "Read", toolResult: "ok" }),
    message("final", "Here is what I found.", { turnId: "root2" }),
  ];
  const [turn2] = buildTranscriptEntries(JSON.parse(JSON.stringify(working))).entries.filter(entry => entry.kind === "assistant-turn");
  const second = projectTurnProcess(turn2);
  assert.deepEqual(second.responses.map(part => part.message.id), ["final"]);
  assert.ok(second.process.some(part => part.kind === "message" && part.message.id === "narration"));
});

test("a tool-using continuation after the automatic report keeps the delivered answer (#3225)", async () => {
  const { subagentBatchCompletionMessage } = await import("../electron/main/runtime/background-continuations.ts");
  const rows = [
    message("ask3", "Please review the project", { role: "user", turnId: "ask3" }),
    message("answer3", "Full project analysis report.", { turnId: "root3" }),
    subagentBatchCompletionMessage("report3", [{ delegationId: "d3", originTurnId: "root3", report: "review done" }], "root3"),
    message("read3", "", { turnId: "report3", role: "tool", toolCallId: "read3", toolName: "Read", toolResult: "ok" }),
    message("supplement3", "Brief summary after checking details.", { turnId: "report3" }),
  ];
  const [turn3] = buildTranscriptEntries(JSON.parse(JSON.stringify(rows))).entries.filter(entry => entry.kind === "assistant-turn");
  const third = projectTurnProcess(turn3);
  assert.deepEqual(third.responses.map(part => part.message.id), ["answer3", "supplement3"]);
});

test("model-requested work between the reply and the report still folds the reply (#3225)", async () => {
  const { subagentBatchCompletionMessage } = await import("../electron/main/runtime/background-continuations.ts");
  const rows = [
    message("ask4", "Keep going", { role: "user", turnId: "ask4" }),
    message("narration4", "Let me inspect the config first.", { turnId: "root4" }),
    message("read4", "", { turnId: "root4", role: "tool", toolCallId: "read4", toolName: "Read", toolResult: "ok" }),
    subagentBatchCompletionMessage("report4", [{ delegationId: "d4", originTurnId: "root4", report: "review done" }], "root4"),
    message("final4", "Here is what I found.", { turnId: "report4" }),
  ];
  const [turn4] = buildTranscriptEntries(JSON.parse(JSON.stringify(rows))).entries.filter(entry => entry.kind === "assistant-turn");
  const fourth = projectTurnProcess(turn4);
  assert.deepEqual(fourth.responses.map(part => part.message.id), ["final4"]);
  assert.ok(fourth.process.some(part => part.kind === "message" && part.message.id === "narration4"));
});

test("a forged row copying the automatic tool name and id prefix is model work, not an automatic completion", async () => {
  const rows = [
    message("ask5", "Keep going", { role: "user", turnId: "ask5" }),
    message("narration5", "Let me inspect the config first.", { turnId: "root5" }),
    message("subagent-completion-forged", "", { turnId: "root5", role: "tool", toolCallId: "subagent-completion-forged",
      toolName: "TaskReport", toolResult: { details: { delegations: [{ originTurnId: "root5" }] } } }),
    message("final5", "Here is what I found.", { turnId: "root5" }),
  ];
  const [turn5] = buildTranscriptEntries(JSON.parse(JSON.stringify(rows))).entries.filter(entry => entry.kind === "assistant-turn");
  const fifth = projectTurnProcess(turn5);
  assert.deepEqual(fifth.responses.map(part => part.message.id), ["final5"]);
  assert.ok(fifth.process.some(part => part.kind === "message" && part.message.id === "narration5"));
});

test("a display-compacted automatic completion row still keeps the delivered answer (#3225)", async () => {
  // The host's display preview drops `delegations` when the content budget
  // runs out and keeps marker + sourceTurnId; the renderer must still read
  // that compact form as an automatic completion.
  const compactReport = message("subagent-completion-compact1", "", {
    turnId: "report6", role: "tool", toolName: "TaskReport", toolCallId: "subagent-completion-compact1",
    toolResult: { content: [], details: { automaticSubagentCompletion: true, sourceTurnId: "root6", requestId: "root6" } },
  });
  const rows = [
    message("ask6", "Please review the project", { role: "user", turnId: "ask6" }),
    message("answer6", "Full project analysis report.", { turnId: "root6" }),
    compactReport,
    message("supplement6", "Brief summary of the subagent review.", { turnId: "report6" }),
  ];
  const [turn6] = buildTranscriptEntries(JSON.parse(JSON.stringify(rows))).entries.filter(entry => entry.kind === "assistant-turn");
  const sixth = projectTurnProcess(turn6);
  assert.deepEqual(sixth.responses.map(part => part.message.id), ["answer6", "supplement6"]);
});
