import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  assistantTurnContent,
  assistantTurnTools,
  assistantTurnResponseOutputTokens,
  assistantTurnResponseOutputIsEstimated,
  assistantTurnUsage,
  buildTranscriptEntries,
  messageThinking,
  reuseTranscriptEntries,
  subagentRunsEqual,
} = await import("../src/lib/assistant-turns.ts");
const { scriptSummary } = await import("../src/lib/script-activity.ts");
const { processContainsMessage } = await import("../src/lib/turn-process.ts");
const { backgroundBatchCompletionMessage, subagentBatchCompletionMessage } = await import("../electron/main/runtime/background-continuations.ts");
const { getAssistantTurnSummary, getRequestSummary } = await import("../src/lib/transcript-summary.ts");

test("replay links CI failure and retry through their source turns across an independent question", async () => {
  const reply = (turnId, content, operationId) => message(content, "assistant", content, {
    turnId, responseDurationMs: 100, usage: { operationId, inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 19 },
  });
  const rows = [message("user", "user", "deliver"), reply("a", "waiting", "1"),
    message("other", "user", "question"), reply("b", "independent", "2"),
    backgroundBatchCompletionMessage(["ci"], "resume", [{ exitCode: 1 }], "a"),
    reply("resume", "fixed", "3"), reply("resume", "replay", "3"),
    subagentBatchCompletionMessage("finish", [{ delegationId: "retry", originTurnId: "resume", report: "passed" }]),
    reply("finish", "merged", "4")];
  const { entries } = buildTranscriptEntries(JSON.parse(JSON.stringify(rows)));
  assert.equal(entries.length, 5);
  assert.equal(assistantTurnContent(entries[1]), "waiting");
  const summary = getRequestSummary(entries.at(-1));
  assert.deepEqual(summary.tools.map(tool => tool.toolName), ["BashOutput", "TaskReport"]);
  // Replies that only automatic completions followed stay answers (#3225),
  // so the request keeps every checkpoint reply it settled outside the process.
  assert.deepEqual(summary.responses.map(part => part.message.content), ["waiting", "replay", "merged"]);
  assert.equal(summary.usage.inputTokens, 30);
  assert.equal(summary.usage.outputTokens, 6);
  assert.equal(summary.usage.totalTokens, 57);
  assert.equal(summary.usage.cacheReadTokens, 9);
  assert.equal(summary.usage.cacheWriteTokens, 12);
  assert.equal(summary.responseDurationMs, 300);
  assert.equal(assistantTurnUsage(entries[3]).totalTokens, 19);
  const { latestTurnContextInspector } = await import("../src/lib/latest-turn-context.ts");
  assert.equal(latestTurnContextInspector(rows, {}, []).turnUsage.totalTokens, 57);
  assert.equal(buildTranscriptEntries(rows.slice(2, 6)).entries.length, 3);
});

test("reopened CI history preserves both outcomes, tool details and copy targets without guessing legacy origins", async () => {
  const { requestPrompt } = await import("../src/lib/continuation-source.ts");
  const stage = (id, turnId, content) => message(id, "assistant", content, { turnId });
  const job = (id, turnId, source, exitCode, output) => backgroundBatchCompletionMessage([id], turnId,
    [{ state: exitCode ? "failed" : "completed", exitCode, output }], source, "submit");
  const history = [message("ask", "user", "Submit and monitor CI", { turnId: "submit" }),
    stage("wait", "submit", "Submitted"), message("other", "user", "Unrelated", { turnId: "question" }),
    stage("other-reply", "question", "Separate answer"), job("first", "fix", "submit", 1, "lint failed"),
    message("edit", "tool", "patched", { turnId: "fix", toolCallId: "edit", toolName: "Edit", toolDurationMs: 750 }),
    stage("push", "fix", "Fixed and pushed"), job("second", "merge", "fix", 0, "CI passed"),
    message("merge", "tool", "merged", { turnId: "merge", toolCallId: "merge", toolName: "Bash", toolDurationMs: 250 }),
    stage("final", "merge", "Merged")];
  const restored = JSON.parse(JSON.stringify(history));
  const groups = buildTranscriptEntries(restored).entries.filter(entry => entry.kind === "assistant-turn");
  assert.equal(groups.length, 3);
  const summary = getRequestSummary(groups.at(-1));
  assert.deepEqual(summary.tools.map(tool => [tool.turnId, tool.toolName, tool.toolDurationMs]), [
    ["fix", "BashOutput", undefined], ["fix", "Edit", 750], ["merge", "BashOutput", undefined], ["merge", "Bash", 250],
  ]);
  assert.deepEqual(summary.tools.filter(tool => tool.toolName === "BashOutput").map(tool => {
    const { job, sourceTurnId } = tool.toolResult.details;
    return [sourceTurnId, job.exitCode, job.output];
  }), [["submit", 1, "lint failed"], ["fix", 0, "CI passed"]]);
  assert.equal(assistantTurnContent(groups[0]), "Submitted");
  assert.equal(assistantTurnContent(groups[2]), "Fixed and pushed\n\nMerged");
  assert.equal(assistantTurnContent(groups[1]), "Separate answer");
  assert.equal(summary.actionMessage.id, "final");
  assert.equal(requestPrompt(restored, restored.indexOf(summary.actionMessage))?.id, "ask");
  for (const row of restored.filter(item => item.toolName === "BashOutput")) {
    delete row.toolResult.details.requestId;
    delete row.toolResult.details.sourceTurnId;
  }
  assert.equal(buildTranscriptEntries(restored).entries.filter(entry => entry.kind === "assistant-turn").length, 4);
  assert.equal(requestPrompt(restored, restored.length - 1), undefined);
});

test("bounded history joins a compact TaskReport but never a conflicting delivery list", () => {
  const receipt = subagentBatchCompletionMessage("resume", [{ delegationId: "d", originTurnId: "root" }], "root");
  const details = receipt.toolResult.details;
  delete details.delegations;
  details.sourceTurnId = "root";
  const rows = [message("a", "assistant", "start", { turnId: "root" }), receipt,
    message("b", "assistant", "done", { turnId: "resume" })];
  assert.equal(buildTranscriptEntries(rows).entries.length, 1);
  details.delegations = [{ originTurnId: "other" }, { originTurnId: "root" }];
  assert.equal(buildTranscriptEntries(rows).entries.length, 2);
});

test("a partial history page joins explicit sources before and after loading earlier stages", () => {
  const rows = [message("u", "user", "go", { turnId: "root" }), message("a", "assistant", "waiting", { turnId: "root" }),
    backgroundBatchCompletionMessage(["first"], "first", [{}], "root", "root"),
    message("b", "assistant", "checked", { turnId: "first" }),
    subagentBatchCompletionMessage("second", [{ delegationId: "d", originTurnId: "first" }], "root"),
    message("c", "assistant", "done", { turnId: "second" }),
    backgroundBatchCompletionMessage(["last"], "third", [{}], "second", "root"),
    message("d", "assistant", "merged", { turnId: "third" })];
  for (const offset of [4, 3, 2, 0]) {
    const { entries } = buildTranscriptEntries(structuredClone(rows.slice(offset)));
    const groups = entries.filter(entry => entry.kind === "assistant-turn");
    assert.equal(groups.length, 1, `page beginning at ${offset}`);
    assert.equal(getAssistantTurnSummary(groups[0]).responses.at(-1).message.content, "merged");
    assert.equal(assistantTurnTools(groups[0]).length, offset > 2 ? 2 : 3);
  }
});

test("mixed provider replay keeps hidden usage, error costs and elapsed time without summing parallel workers", async () => {
  const { turnProcessTiming } = await import("../src/lib/turn-process.ts");
  const { summarizeModelCalls } = await import("@pi-desktop/shared");
  const at = seconds => new Date(seconds * 1000).toISOString();
  const usage = (operationId, providerId, outputTokens, durationMs, total) => ({
    operationId, providerId, modelId: `${providerId}-model`, aggregation: "operation",
    inputTokens: 5, outputTokens, totalTokens: 5 + outputTokens, costStatus: "reported",
    cost: { input: 0, output: total, cacheRead: 0, cacheWrite: 0, total }, modelCall: { durationMs },
  });
  const hidden = message("hidden", "assistant", "", { turnId: "root", createdAt: at(0), status: "complete",
    thinking: "[reasoning not retained for this turn]", usage: usage("first", "one", 10, 1000, 1), responseDurationMs: 1000 });
  const tools = ["one", "two", "three"].map(id => message(id, "tool", "", { turnId: "root", toolName: "Task",
    toolCallId: id, createdAt: at(1), toolDurationMs: 9000, toolStatus: "success" }));
  const report = { ...subagentBatchCompletionMessage("last", tools.map(tool => ({
    delegationId: tool.id, originTurnId: "root", durationMs: 9000, report: "ok" }))), createdAt: at(10) };
  const failed = message("failed", "assistant", "partial", { status: "error", error: { message: "interrupted" },
    createdAt: at(12), turnId: "last", usage: usage("last", "two", 15, 3000, 2), responseDurationMs: 3000 });
  const rows = [hidden, ...tools, { ...hidden, id: "nested", parentToolCallId: "one", usage: usage("delegate", "three", 77, 500, 7) },
    report, structuredClone(report), failed, { ...failed, id: "replay", status: "aborted" }];
  const original = structuredClone(rows);
  const { entries } = buildTranscriptEntries(rows);
  assert.equal(entries.length, 1);
  const summary = getAssistantTurnSummary(entries[0]);
  assert.equal(summary.tools.length, 4);
  assert.equal(summary.hasError, true);
  assert.equal(summary.usage.cost.total, 3);
  assert.equal(summary.usage.outputTokens, 25);
  assert.equal(summary.usage.inputTokens, 10);
  assert.equal(summary.responseDurationMs, 4000);
  assert.equal(summary.responseOutputTokens, 25);
  assert.equal(summarizeModelCalls(summary.usage).average, 6.25);
  assert.deepEqual(summary.usage.operations.map(operation => operation.providerId), ["one", "two"]);
  assert.deepEqual(turnProcessTiming(entries[0].parts), { startedAt: 1000, endedAt: 15000 });
  assert.deepEqual(turnProcessTiming([]), { startedAt: undefined, endedAt: undefined });
  assert.deepEqual(rows, original);
});

test("regenerate targets the initiating prompt after a promoted question, never an unrelated fallback", async () => {
  const { requestPrompt } = await import("../src/lib/continuation-source.ts");
  const rows = [message("start", "user", "A", { turnId: "root" }), message("a", "assistant", "wait", { turnId: "root" }),
    message("other", "user", "B", { turnId: "second" }), message("b", "assistant", "answer", { turnId: "second" }),
    backgroundBatchCompletionMessage(["ci"], "resume", [{}], "root"), message("done", "assistant", "merged", { turnId: "resume" })];
  assert.equal(requestPrompt(rows, 5)?.id, "start");
  assert.equal(requestPrompt(rows, 3)?.id, "other");
  assert.equal(requestPrompt(rows.slice(1), 4), undefined);
  const legacy = [...rows];
  legacy[4] = backgroundBatchCompletionMessage(["ci"], "resume", [{}]);
  assert.equal(requestPrompt(legacy, 5), undefined);
  const projection = buildTranscriptEntries(rows, [mark("compact", "b")]);
  assert.deepEqual(projection.entries.map(entry => entry.kind), ["message", "assistant-turn", "message", "assistant-turn", "compaction", "assistant-turn"]);
  assert.equal(getAssistantTurnSummary(projection.entries.at(-1)).actionMessage.id, "done");
  assert.equal(getAssistantTurnSummary(projection.entries[3]).actionMessage.id, "b");
});

test("a compacted receipt retains its reply and an interrupted metrics-only operation on reload", async () => {
  const { projectMessageEnd, settleTranscriptAfterError } = await import("../src/lib/session-transcript.ts");
  const { turnProcessTiming } = await import("../src/lib/turn-process.ts");
  const receipt = backgroundBatchCompletionMessage(["ci"], "resume", [{}], "root");
  const first = message("hidden", "assistant", "", { turnId: "root", createdAt: new Date(1000).toISOString(),
    usage: { operationId: "op-1", inputTokens: 1, outputTokens: 10, totalTokens: 11 }, responseDurationMs: 100 });
  const aborted = message("stop", "assistant", "", { turnId: "resume", status: "aborted", createdAt: new Date(9000).toISOString(),
    usage: { operationId: "op-2", inputTokens: 1, outputTokens: 20, totalTokens: 21 }, responseDurationMs: 200 });
  const rows = [first, { ...receipt, createdAt: new Date(2000).toISOString() },
    { ...aborted, id: "previous", status: "complete", usage: { ...aborted.usage, outputTokens: 5, totalTokens: 6 } }];
  const live = settleTranscriptAfterError(projectMessageEnd(rows, { type: "message_end", message: aborted }), true);
  assert.equal(live.at(-1).id, "stop");
  for (const history of [live, structuredClone([...rows, aborted])]) {
    const { entries } = buildTranscriptEntries(history, [mark("checkpoint", receipt.id)]);
    assert.deepEqual(entries.map(entry => entry.kind), ["assistant-turn", "compaction", "assistant-turn"]);
    const summary = getRequestSummary(entries.at(-1));
    assert.equal(summary.usage.outputTokens, 30);
    assert.equal(summary.responseOutputTokens, 30);
    assert.equal(summary.responseDurationMs, 300);
    assert.equal(summary.stopped, true);
    assert.deepEqual(turnProcessTiming(entries.flatMap(entry => entry.parts ?? []), entries.flatMap(entry => entry.modelMessages ?? [])), { startedAt: 1000, endedAt: 9200 });
  }
});

test("a compacted initial stage and resumed answer retain one clock, status and atomic ledger", async () => {
  const { turnProcessPhase } = await import("../src/lib/turn-process.ts");
  const usage = operationId => ({ operationId, inputTokens: 8, outputTokens: 10, totalTokens: 18 });
  const first = message("first", "assistant", "progress", { turnId: "root", usage: usage("a"), responseDurationMs: 1000 });
  const rows = [first, message("shell", "tool", "", { turnId: "root", toolName: "Bash", toolCallId: "shell" }),
    message("paused", "assistant", "waiting", { turnId: "root", status: "aborted", usage: usage("b"), responseDurationMs: 1000 }),
    backgroundBatchCompletionMessage(["job"], "resume", [{}], "root"),
    { ...first, id: "replayed", turnId: "resume", responseDurationMs: undefined },
    message("rollup", "assistant", "", { turnId: "resume", responseDurationMs: 2000, usage: {
      inputTokens: 16, outputTokens: 20, totalTokens: 36, operations: [usage("a"), usage("b")] } }),
    message("done", "assistant", "finished", { turnId: "resume", usage: usage("c"), responseDurationMs: 1000 })];
  const { entries } = buildTranscriptEntries(rows, [mark("cp", "shell")]);
  assert.deepEqual(entries.map(entry => entry.kind), ["assistant-turn", "compaction", "assistant-turn"]);
  const summary = getRequestSummary(entries.at(-1));
  assert.equal(summary.usage.totalTokens, 54);
  assert.equal(summary.responseDurationMs, 3000);
  assert.equal(summary.responseOutputTokens, 30);
  assert.deepEqual(turnProcessPhase({ parts: entries.at(-1).parts, isActive: false, stopped: summary.stopped, failed: summary.hasError }), { kind: "completed" });
});

test("aggregate replay covers missing atomic timing once or omits an incomplete speed", async () => {
  const { calculateTokenRate } = await import("../src/lib/context-usage.ts");
  const operation = operationId => ({ operationId, inputTokens: 8, outputTokens: 10, totalTokens: 18 });
  const first = message("first", "assistant", "start", { usage: operation("first"), responseDurationMs: 1000 });
  const aggregate = message("rollup", "assistant", "done", { usage: { inputTokens: 16, outputTokens: 20,
    totalTokens: 36, operations: [operation("first"), operation("next")] }, responseDurationMs: 2000 });
  for (const rows of [[first, aggregate], [aggregate, first, { ...aggregate, id: "replay" }]]) {
    const summary = getAssistantTurnSummary(buildTranscriptEntries(rows).entries[0]);
    assert.equal(summary.responseDurationMs, 2000);
    assert.equal(calculateTokenRate(summary.responseOutputTokens, summary.responseDurationMs, summary.usage), 10);
  }
  const partial = getAssistantTurnSummary(buildTranscriptEntries([first, { ...aggregate, responseDurationMs: undefined }]).entries[0]);
  assert.equal(partial.usage.totalTokens, 36);
  assert.equal(calculateTokenRate(partial.responseOutputTokens, partial.responseDurationMs, partial.usage), undefined);
  const overlap = { ...aggregate, id: "overlap", usage: { ...aggregate.usage, operations: [operation("next"), operation("last")] } };
  for (const rows of [[first, aggregate, overlap], [overlap, aggregate, first]]) {
    const summary = getAssistantTurnSummary(buildTranscriptEntries(rows).entries[0]);
    assert.equal(summary.responseDurationMs, 3000);
    assert.equal(calculateTokenRate(summary.responseOutputTokens, summary.responseDurationMs, summary.usage), 10);
  }
});

test("steering, system notices and compaction preserve every stage of one resumed request", () => {
  const reply = id => message(id, "assistant", id, { turnId: "root", usage: { operationId: id, inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
  const rows = [message("user", "user", "ship", { turnId: "root" }), reply("plan"),
    message("steer", "user", "check CI", { turnId: "root", steering: true }), reply("check"),
    message("notice", "system", "workspace changed"), reply("wait"),
    backgroundBatchCompletionMessage(["ci"], "resume", [{ exitCode: 0 }], "root"),
    { ...reply("merged"), turnId: "resume" }];
  const { entries, visible } = buildTranscriptEntries(rows, [mark("checkpoint", "check")]);
  assert.deepEqual(visible.map(row => row.id), rows.map(row => row.id));
  assert.deepEqual(entries.map(entry => entry.message?.id ?? entry.mark?.id ?? entry.kind),
    ["user", "assistant-turn", "steer", "assistant-turn", "checkpoint", "notice", "assistant-turn"]);
  const summary = getRequestSummary(entries.at(-1));
  assert.deepEqual(summary.messages.map(row => row.id), ["plan", "check", "wait", "merged"]);
  assert.deepEqual(summary.tools.map(row => row.toolName), ["BashOutput"]);
  assert.equal(summary.usage.totalTokens, 12);
});

test("a delivery alone never moves earlier replies across steering or checkpoints", () => {
  const rows = [message("before", "assistant", "before", { turnId: "root" }),
    message("middle", "assistant", "middle", { turnId: "root" }),
    message("steer", "user", "more", { turnId: "root", steering: true }),
    message("after", "assistant", "after", { turnId: "root" })];
  for (const receipt of [backgroundBatchCompletionMessage(["job"], "next", [{}], "root"),
    subagentBatchCompletionMessage("next", [{ delegationId: "task", originTurnId: "root" }])]) {
    const delivered = [...rows, receipt];
    for (const history of [rows, delivered, [...delivered, message("final", "assistant", "final", { turnId: "next" })]]) {
      const { entries } = buildTranscriptEntries(history, [mark("checkpoint", "before")]);
      const order = entries.flatMap(entry => entry.parts?.flatMap(part => part.message?.id ?? []) ?? entry.message?.id ?? entry.mark.id);
      assert.deepEqual(order, ["before", "checkpoint", "middle", "steer", "after", ...(history.length === 6 ? ["final"] : [])]);
    }
  }
});

test("codemode groups out-of-order children without losing search, review or updates", () => {
  const script = message("parent", "tool", "done", { toolName: "codemode", toolCallId: "code", toolStatus: "error" });
  const child = (id, toolName, toolStatus) => message(id, "tool", "", {
    toolName, toolStatus, toolCallId: id, nestedParentToolCallId: "code", toolArgs: { path: "file.md" },
  });
  const write = child("w", "Write", "success");
  const edit = child("e", "Edit", "success");
  const plugin = child("p", "plugin_publish", "running");
  const project = call => buildTranscriptEntries([write, script, edit, call]).entries;
  const first = project(plugin);
  assert.equal(first[0].parts[0].items.length, 1);
  assert.deepEqual(assistantTurnTools(first[0]), [script, write, edit, plugin]);
  assert.equal(processContainsMessage(first[0].parts, "p"), true);
  assert.equal(scriptSummary(first[0].parts[0].items[0].nested, false).uncertain, true);
  const denied = { ...plugin, toolStatus: "error", toolResult: { details: { denied: true } } };
  const next = reuseTranscriptEntries(first, project(denied));
  assert.notEqual(next[0], first[0]);
  assert.deepEqual(scriptSummary(next[0].parts[0].items[0].nested, false), {
    files: 1, failed: 0, denied: 1, uncertain: false,
  });
  assert.equal(reuseTranscriptEntries(next, project(denied)), next);
  const interrupted = { ...write, toolStatus: "error", toolResult: { details: { errorKind: "aborted" } } };
  assert.deepEqual(scriptSummary([interrupted], false), { files: 0, failed: 0, denied: 0, uncertain: true });
});

test("codemode never adopts another turn's children or hides ambiguous and orphan rows", () => {
  const parent = message("code", "tool", "done", { toolName: "codemode", toolCallId: "code" });
  const child = message("call", "tool", "result", { toolName: "Read", nestedParentToolCallId: "code" });
  for (const rows of [[child], [parent, { ...parent, id: "other" }, child],
    [parent, message("user", "user", "again"), child], [{ ...parent, turnId: "1" }, { ...child, turnId: "2" }]]) {
    const turns = buildTranscriptEntries(rows).entries.filter(entry => entry.kind === "assistant-turn");
    const items = turns.flatMap(turn => turn.parts.flatMap(part => part.items));
    assert.equal(items.at(-1).message.id, "call");
    assert.ok(items.every(item => !item.nested));
  }
});

function message(id, role, content, extra = {}) {
  return {
    id,
    role,
    content,
    createdAt: `2026-07-28T00:00:0${id.length}.000Z`,
    ...extra,
  };
}

test("groups assistant fragments and tools into one conversational turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Fix the issue"),
    message("intro", "assistant", "I will inspect the code."),
    message("read", "tool", "result", {
      toolName: "Read",
      toolCallId: "read",
    }),
    message("followup", "assistant", "The problem is in the renderer."),
    message("edit", "tool", "done", {
      toolName: "Edit",
      toolCallId: "edit",
    }),
    message("final", "assistant", "Fixed and verified."),
  ]);

  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, "message");
  assert.equal(entries[1].kind, "assistant-turn");
  assert.deepEqual(
    entries[1].parts.map((part) => part.kind),
    ["message", "activity", "message", "activity", "message"],
  );
  assert.equal(entries[1].anchorId, "intro");
  assert.equal(
    assistantTurnContent(entries[1]),
    "I will inspect the code.\n\nThe problem is in the renderer.\n\nFixed and verified.",
  );
});

test("assistant turn output prefers exact usage and falls back to stopped estimates", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Stop"),
    message("first", "assistant", "Partial", { responseOutputTokens: 7 }),
    message("second", "assistant", "Done", {
      usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
      responseOutputTokens: 99,
    }),
  ]);
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.equal(assistantTurnResponseOutputTokens(turn), 10);
  assert.equal(assistantTurnResponseOutputIsEstimated(turn), true);
});

test("keeps a recovered tool error inside one successful assistant turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Inspect the handlers"),
    message("read", "tool", "directory", {
      toolName: "Read",
      toolCallId: "read",
      toolStatus: "error",
      isError: true,
    }),
    message("recovery", "assistant", "I will list the directory instead."),
    message("glob", "tool", "router.go", {
      toolName: "Glob",
      toolCallId: "glob",
      toolStatus: "success",
    }),
    message("final", "assistant", "The handler is registered in router.go."),
  ]);

  assert.equal(entries.length, 2);
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(
    turn.parts.map((part) => part.kind),
    ["activity", "message", "activity", "message"],
  );
  assert.equal(turn.parts[0].items[0].message.toolStatus, "error");
  assert.equal(turn.parts[0].items[0].message.isError, true);
  assert.equal(turn.parts[2].items[0].message.toolStatus, "success");
  assert.match(assistantTurnContent(turn), /registered in router\.go/);
});

test("starts a new assistant turn only after the next user message", () => {
  const { entries } = buildTranscriptEntries([
    message("user-1", "user", "First"),
    message("assistant-1", "assistant", "First response"),
    message("user-2", "user", "Second"),
    message("assistant-2", "assistant", "Second response"),
  ]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn", "message", "assistant-turn"],
  );
});

test("keeps thinking and tool-only activity in the assistant turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Inspect"),
    message("thinking", "assistant", "", { thinking: "Planning" }),
    message("tool", "tool", "result", {
      toolName: "Read",
      toolCallId: "tool",
    }),
    message("answer", "assistant", "Done"),
  ]);

  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.equal(turn.parts[0].kind, "activity");
  assert.deepEqual(
    turn.parts[0].items.map((item) => item.kind),
    ["thinking", "tool"],
  );
  assert.equal(turn.parts[0].endedAt, "2026-07-28T00:00:06.000Z");
});

test("aggregates provider usage across response fragments", () => {
  const usage = {
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 2,
    totalTokens: 14,
  };
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Count"),
    message("first", "assistant", "One", { usage }),
    message("tool", "tool", "result", { toolCallId: "tool" }),
    message("second", "assistant", "Two", { usage }),
  ]);
  const turn = entries[1];

  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(assistantTurnUsage(turn), {
    inputTokens: 20,
    outputTokens: 8,
    cacheReadTokens: 4,
    totalTokens: 28,
  });
});

test("nests delegate rows under the Task call that spawned them", () => {
  const { entries, visible } = buildTranscriptEntries([
    message("user", "user", "Audit the store"),
    message("task", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-1",
    }),
    message("delegate-think", "assistant", "", {
      thinking: "Looking for the reducer",
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
    message("delegate-read", "tool", "file", {
      toolName: "Read",
      toolCallId: "read-1",
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
    message("delegate-report", "assistant", "Two dead branches.", {
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
    message("final", "assistant", "Removed both."),
  ]);

  // The delegate's rows are not transcript rows: the minimap and the turn
  // stream only ever see the parent's `Task` call.
  assert.deepEqual(
    visible.map((entry) => entry.id),
    ["user", "task", "final"],
  );
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  const activity = turn.parts[0];
  assert.equal(activity.kind, "activity");
  assert.equal(activity.items.length, 1);
  assert.equal(activity.items[0].message.id, "task");
  assert.equal(activity.items[0].delegate.agentName, "code-reviewer");
  assert.deepEqual(
    activity.items[0].delegate.items.map((item) => item.kind),
    ["thinking", "tool", "answer"],
  );
});

test("parallel delegate nodes keep parent Task order when child rows interleave", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Fan out"),
    message("task-a", "tool", "first report", {
      toolName: "Task",
      toolCallId: "task-a",
    }),
    message("task-b", "tool", "second report", {
      toolName: "Task",
      toolCallId: "task-b",
    }),
    message("b-read", "tool", "b", {
      toolName: "Read",
      parentToolCallId: "task-b",
      agentName: "scout-b",
    }),
    message("a-read", "tool", "a", {
      toolName: "Read",
      parentToolCallId: "task-a",
      agentName: "scout-a",
    }),
    message("final", "assistant", "Both finished."),
  ]);

  const activity = entries[1].parts[0];
  assert.equal(activity.kind, "activity");
  assert.deepEqual(
    activity.items.map((item) => item.message.id),
    ["task-a", "task-b"],
  );
  assert.deepEqual(
    activity.items.map((item) => item.delegate.agentName),
    ["scout-a", "scout-b"],
  );
});

test("a delegate turn with both reasoning and text keeps both rows", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Delegate"),
    message("task", "tool", "report", { toolName: "Task", toolCallId: "t" }),
    message("both", "assistant", "Here is the report.", {
      thinking: "Summarizing",
      parentToolCallId: "t",
    }),
  ]);

  const delegate = entries[1].parts[0].items[0].delegate;
  assert.equal(delegate.agentName, undefined);
  assert.deepEqual(
    delegate.items.map((item) => item.kind),
    ["thinking", "answer"],
  );
});

test("a resumed delegation continues in the latest Task card (ADR 0279)", () => {
  const { entries, visible } = buildTranscriptEntries([
    message("user", "user", "Audit the store"),
    message("task-1", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-1",
      toolArgs: { agent: "explorer", task: "Explore the parser." },
      toolResult: { details: { delegationId: "del-1" } },
    }),
    message("delegate-1", "assistant", "Found the parser.", {
      parentToolCallId: "task-1",
      agentName: "explorer",
    }),
    message("task-2", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-2",
      toolArgs: { agent: "explorer", task: "Now cover the lexer.", resume: "del-1" },
      toolResult: { details: { delegationId: "del-2" } },
    }),
    message("delegate-2", "assistant", "Covered the lexer.", {
      parentToolCallId: "task-2",
      agentName: "explorer",
    }),
    message("final", "assistant", "Both halves are covered."),
  ]);

  // Each `Task` call still owns its own row in the parent's turn stream…
  assert.deepEqual(
    visible.map((entry) => entry.id),
    ["user", "task-1", "task-2", "final"],
  );
  const turn = entries[1];
  const activity = turn.parts[0];
  assert.equal(activity.kind, "activity");
  assert.equal(activity.items.length, 2);
  // …but the chain's rows all live on the latest card, in production order, so
  // a resumed run reads as one continuing conversation instead of a card that
  // starts from nothing.
  assert.equal(activity.items[0].delegate, undefined);
  assert.equal(activity.items[1].delegate.agentName, "explorer");
  assert.deepEqual(
    activity.items[1].delegate.items.map((item) => item.message.id),
    ["delegate-1", "delegate-2"],
  );
});

test("a resume link whose parent Task row is gone leaves the card intact", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Audit the store"),
    message("task-2", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-2",
      toolArgs: { agent: "explorer", task: "More.", resume: "del-1" },
      toolResult: { details: { delegationId: "del-2" } },
    }),
    message("delegate-2", "assistant", "More.", {
      parentToolCallId: "task-2",
      agentName: "explorer",
    }),
  ]);

  const delegate = entries[1].parts[0].items[0].delegate;
  assert.deepEqual(
    delegate.items.map((item) => item.message.id),
    ["delegate-2"],
  );
});

function mark(id, throughMessageId, overrides = {}) {
  return {
    id,
    throughMessageId,
    generation: 1,
    summaryTokens: 900,
    summarized: true,
    ...overrides,
  };
}

test("a compaction row divides the transcript right after the message it covers", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("user-1", "user", "First"),
      message("assistant-1", "assistant", "First response"),
      message("user-2", "user", "Second"),
      message("assistant-2", "assistant", "Second response"),
    ],
    [mark("cp-1", "assistant-1")],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn", "compaction", "message", "assistant-turn"],
  );
  assert.equal(entries[2].mark.id, "cp-1");
});

test("checkpoint reuse observes a backfilled summary and its recorded metadata", () => {
  const messages = [message("anchor", "user", "Start")];
  const live = mark("checkpoint", "anchor");
  const project = (mark) => buildTranscriptEntries(messages, [mark]).entries;
  let previous = project(live);
  let checkpoint = live;
  for (const change of [{ summary: "One" }, { summary: "Two" }, { modelId: "model-a" },
    { providerId: "provider-a" }, { createdAt: "2026-11-28T14:32:00Z" }]) {
    checkpoint = { ...checkpoint, ...change };
    const next = reuseTranscriptEntries(previous, project(checkpoint));
    assert.deepEqual(next[1].mark, checkpoint);
    assert.equal(next[0], previous[0], "unrelated history should stay settled");
    previous = next;
  }
});

test("a compaction row ends the assistant turn it lands inside", () => {
  // The runtime splices its checkpoint after the anchor entry, so a later
  // fragment of the same provider turn belongs to a new visual turn here too.
  const { entries } = buildTranscriptEntries(
    [
      message("user", "user", "Work"),
      message("before", "assistant", "Reading"),
      message("tool", "tool", "result", { toolName: "Read", toolCallId: "t" }),
      message("after", "assistant", "Done"),
    ],
    [mark("cp-1", "tool")],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn", "compaction", "assistant-turn"],
  );
  assert.equal(entries[3].id, "after");
});

test("every checkpoint gets its own row, and an orphaned one gets none", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("user-1", "user", "First"),
      message("user-2", "user", "Second"),
    ],
    [
      mark("cp-1", "user-1"),
      mark("cp-2", "user-2", { generation: 2, summarized: false }),
      // Its anchor was rewritten away, so this checkpoint has nowhere to sit.
      mark("cp-3", "gone"),
    ],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "compaction", "message", "compaction"],
  );
  assert.deepEqual(
    entries
      .filter((entry) => entry.kind === "compaction")
      .map((entry) => entry.mark.id),
    ["cp-1", "cp-2"],
  );
});

test("delegate runs compare by rows so memoized groups still update", () => {
  const rowA = message("a", "tool", "one", { toolCallId: "a" });
  const rowB = message("b", "tool", "two", { toolCallId: "b" });
  const run = (items, agentName) => ({
    ...(agentName ? { agentName } : {}),
    items,
  });

  assert.equal(subagentRunsEqual(undefined, undefined), true);
  assert.equal(subagentRunsEqual(run([]), undefined), false);
  // Rebuilt on every render, so identity never matches: the rows must.
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "tool", message: rowA }], "reviewer"),
      run([{ kind: "tool", message: rowA }], "reviewer"),
    ),
    true,
  );
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "tool", message: rowA }]),
      run([{ kind: "tool", message: rowB }]),
    ),
    false,
  );
  // A streamed row grew: same length, same message, different kind.
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "thinking", message: rowA }]),
      run([{ kind: "answer", message: rowA }]),
    ),
    false,
  );
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "tool", message: rowA }], "reviewer"),
      run([{ kind: "tool", message: rowA }], "planner"),
    ),
    false,
  );
});

test("parent tools after a Task fan-out stay out of the delegation card (D319)", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Investigate"),
    message("think-before", "assistant", "", { thinking: "I will delegate." }),
    message("task-a", "tool", "running", {
      toolName: "Task",
      toolCallId: "task-a",
    }),
    message("task-b", "tool", "running", {
      toolName: "Task",
      toolCallId: "task-b",
    }),
    message("think-after", "assistant", "", {
      thinking: "I will keep working in parallel.",
    }),
    message("read", "tool", "file", {
      toolName: "Read",
      toolCallId: "read",
    }),
    message("wait", "tool", "done", {
      toolName: "TaskWait",
      toolCallId: "wait",
    }),
  ]);

  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(
    turn.parts.map((part) => [
      part.kind,
      part.items.map((item) => item.message.id),
    ]),
    [
      ["activity", ["think-before"]],
      ["activity", ["task-a", "task-b"]],
      ["activity", ["think-after", "read", "wait"]],
    ],
  );
});

test("reuses unchanged activity parts when only the tail thinking token changes", () => {
  const history = [
    message("user", "user", "Work through the files"),
  ];
  for (let index = 0; index < 40; index += 1) {
    history.push(
      message(`read-${index}`, "tool", "ok", {
        toolName: "Read",
        toolCallId: `read-${index}`,
      }),
    );
  }
  history.push(message("mid", "assistant", "Continuing."));
  const thinking = message("think-live", "assistant", "", {
    thinking: "Looking at step 1",
    status: "streaming",
  });
  const first = buildTranscriptEntries([...history, thinking]);
  const nextThinking = {
    ...thinking,
    thinking: "Looking at step 1 and 2",
  };
  const rebuilt = buildTranscriptEntries([...history, nextThinking]);
  const shared = reuseTranscriptEntries(first.entries, rebuilt.entries);
  const firstTurn = first.entries[1];
  const sharedTurn = shared[1];
  assert.equal(firstTurn.kind, "assistant-turn");
  assert.equal(sharedTurn.kind, "assistant-turn");
  const firstTools = firstTurn.parts[0];
  const sharedTools = sharedTurn.parts[0];
  assert.equal(firstTools.kind, "activity");
  assert.equal(sharedTools.kind, "activity");
  assert.equal(sharedTools, firstTools);
  assert.equal(sharedTools.items[0], firstTools.items[0]);
  assert.equal(sharedTools.items[39], firstTools.items[39]);
  const firstMid = firstTurn.parts[1];
  const sharedMid = sharedTurn.parts[1];
  assert.equal(firstMid.kind, "message");
  assert.equal(sharedMid, firstMid);
  const firstThink = firstTurn.parts[2];
  const sharedThink = sharedTurn.parts[2];
  assert.equal(firstThink.kind, "activity");
  assert.equal(sharedThink.kind, "activity");
  assert.notEqual(sharedThink, firstThink);
  assert.equal(sharedThink.items[0].message, nextThinking);
});

test("an echoed reasoning replay placeholder is not shown as thinking (#1945)", () => {
  const placeholder = "[reasoning not retained for this turn]";
  assert.equal(messageThinking(message("a", "assistant", "answer", { thinking: placeholder })), "");
  assert.equal(
    messageThinking(message("b", "assistant", "answer", { thinking: `${placeholder}real plan` })),
    "real plan",
  );
  assert.equal(messageThinking(message("c", "assistant", "answer", { thinking: "real plan" })), "real plan");
  // A placeholder-only row adds no thinking activity to its turn.
  const { entries } = buildTranscriptEntries([
    message("u", "user", "question"),
    message("a", "assistant", "answer", { thinking: placeholder, status: "complete" }),
  ]);
  const turn = entries.find((entry) => entry.kind === "assistant-turn");
  assert.ok(turn);
  assert.equal(JSON.stringify(turn).includes('"kind":"thinking"'), false);
});

test("autonomous conversations remain separate without synthetic user rows", () => {
  const { entries, visible } = buildTranscriptEntries([
    message("first", "assistant", "First round", { turnId: "root-1" }),
    message("tool", "tool", "read result", { turnId: "root-1", toolName: "Read" }),
    message("answer", "assistant", "First result", { turnId: "root-1" }),
    message("second", "assistant", "Second round", { turnId: "root-2" }),
  ]);
  assert.equal(entries.filter((entry) => entry.kind === "assistant-turn").length, 2);
  assert.equal(visible.filter((row) => row.role === "user").length, 0);
});

test("legacy messages and delegates do not create extra root conversation boundaries", () => {
  const { entries } = buildTranscriptEntries([
    message("first", "assistant", "First round", { turnId: "root-1" }),
    message("legacy", "assistant", "Same round", { turnId: " " }),
    message("delegate", "assistant", "Delegate result", { turnId: "delegate-1", parentToolCallId: "task-1" }),
    message("second", "assistant", "Second round", { turnId: "root-2" }),
  ]);
  assert.equal(entries.filter((entry) => entry.kind === "assistant-turn").length, 2);
});

test("reuseTranscriptEntries, rootTurnId, and compaction handle hidden metrics rows (#2999)", () => {
  const placeholder = "[reasoning not retained for this turn]";
  const u1 = { operationId: "op-1", aggregation: "operation", inputTokens: 10, outputTokens: 20, totalTokens: 30 };
  const u2 = { operationId: "op-2", aggregation: "operation", inputTokens: 10, outputTokens: 40, totalTokens: 50 };
  const h1 = message("h1", "assistant", "", { thinking: placeholder, turnId: "root-1", usage: u1, status: "complete" });
  const a1 = message("a1", "assistant", "Done 1", { turnId: "root-1", status: "complete" });
  const h2 = message("h2", "assistant", "", { thinking: placeholder, turnId: "root-2", usage: u2, status: "complete" });
  const a2 = message("a2", "assistant", "Done 2", { turnId: "root-2", status: "complete" });

  const first = buildTranscriptEntries([h1, a1, h2, a2]).entries;
  assert.equal(first.length, 2);
  assert.equal(assistantTurnUsage(first[0])?.outputTokens, 20);
  assert.equal(assistantTurnUsage(first[1])?.outputTokens, 40);

  // Unchanged hidden rows reuse exact entry identity.
  const same = reuseTranscriptEntries(first, buildTranscriptEntries([h1, a1, h2, a2]).entries);
  assert.equal(same, first);

  // Updating a hidden row invalidates only its turn entry.
  const h1Updated = { ...h1, usage: { ...u1, outputTokens: 25, totalTokens: 35 } };
  const updated = reuseTranscriptEntries(first, buildTranscriptEntries([h1Updated, a1, h2, a2]).entries);
  assert.notEqual(updated[0], first[0]);
  assert.equal(updated[1], first[1]);
  assert.equal(assistantTurnUsage(updated[0])?.outputTokens, 25);

  // Compaction anchored on a hidden metrics row divides the turn cleanly.
  const compacted = buildTranscriptEntries(
    [h1, a2],
    [mark("cp-hidden", "h1")],
  ).entries;
  assert.deepEqual(
    compacted.map((entry) => entry.kind),
    ["assistant-turn", "compaction", "assistant-turn"],
  );
  assert.equal(assistantTurnUsage(compacted[0])?.outputTokens, 20);
});
