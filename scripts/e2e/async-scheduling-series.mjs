// A single parent prompt. Only a new TaskReport in the model request can
// launch the next batch; neither the driver nor a timer sends follow-ups.
import assert from "node:assert/strict";

const prompt = "Check 40 batches in sequence with explorers, two in batch 9 and one otherwise. Summarize every finding.";
const batches = Array.from({ length: 40 }, (_, index) => {
  const batch = index + 1;
  return (batch === 9 ? ["a", "b"] : ["a"]).map((part) => {
    const key = `${String(batch).padStart(2, "0")}${part}`;
    return { id: `check_${key}`, task: `Inspect sample ${key}.`, report: `Finding ${key}: passed.` };
  });
});
const checks = batches.flat();
const summary = (findings) => `40 batches, 41 findings: ${findings.toSorted().join(" ")}`;

function parseReports(text) {
  // The tool-data warning precedes the JSON, not part of the delegate output.
  const payload = JSON.parse(text.trim().split("\n").at(-1));
  return payload.reports ?? [payload];
}

function userTexts(messages) {
  return messages.filter((m) => m.role === "user").map(({ content }) =>
    Array.isArray(content) ? content.map((block) => block.text).join("") : content,
  );
}

export function createReportSeries() {
  const workers = new Map();
  const received = [];
  let launched = 0;
  let receipts = 0;

  function respond(messages, send) {
    const users = userTexts(messages);
    const worker = checks.find(({ task }) => users.at(-1) === task);
    if (worker) {
      assert.deepEqual(users, [worker.task]);
      assert.ok(batches[launched - 1]?.includes(worker), `unexpected worker ${worker.id}`);
      assert.ok(!workers.has(worker), `duplicate worker ${worker.id}`);
      workers.set(worker, () => send({ content: worker.report }));
      return true;
    }
    if (!users.includes(prompt)) return false;
    assert.deepEqual(users, [prompt], "no artificial user input on a continuation");

    // Chat Completions may omit the tool result name. Resolve it through
    // the assistant's call and check the entire visible history for repeats.
    const calls = messages.flatMap((m) => m.tool_calls ?? []);
    const reportIds = calls.filter((c) => c.function.name === "TaskReport").map((c) => c.id);
    assert.equal(new Set(reportIds).size, reportIds.length, "each TaskReport has a distinct call");
    const reports = messages.filter((m) => m.role === "tool" && reportIds.includes(m.tool_call_id));
    assert.deepEqual(reports.map((m) => m.tool_call_id), reportIds);
    const history = reports.map((m) => parseReports(m.content));
    const last = messages.at(-1);
    if (last.role === "user") {
      assert.equal(launched, 0, "only the first request may launch without a report");
      assert.deepEqual(history, []);
    } else if (last === reports.at(-1)) {
      assert.equal(receipts, received.length + 1, "one continuation per launched batch");
      const batch = batches[received.length];
      const items = history.pop();
      assert.deepEqual(history, received, "previous reports must appear exactly once");
      assert.deepEqual(items.map((r) => r.report).sort(), batch.map((c) => c.report));
      for (const item of items) {
        assert.equal(item.status, "completed");
        assert.equal(item.error, undefined);
        assert.ok(item.delegationId);
      }
      received.push(items);
      if (received.length === batches.length) {
        send({ content: summary(received.flat().map((r) => r.report)) });
        return true;
      }
    } else {
      assert.deepEqual(history, received, "launch receipts are not automatic deliveries");
      assert.equal(launched, receipts + 1);
      const batch = batches[receipts];
      const results = messages.slice(-batch.length);
      assert.ok(results.every((m) => m.role === "tool"));
      assert.deepEqual(results.map((m) => m.tool_call_id).sort(), batch.map((c) => c.id));
      send({ content: `Batch ${++receipts} launched.` });
      return true;
    }

    const batch = batches[launched++];
    send({
      tool_calls: batch.map(({ id, task }, index) => ({
        index, id, type: "function",
        function: { name: "Task", arguments: JSON.stringify({ agent: "explorer", task, description: task }) },
      })),
    });
    return true;
  }

  async function run({ invoke, sessionId, until }) {
    const submitted = await invoke("agentPrompt", { sessionId, content: prompt });
    assert.equal(submitted.ok, true);
    const idle = async () => (await invoke("agentGetStatus", sessionId)).data.status?.isRunning === false;
    for (const [index, batch] of batches.entries()) {
      await until(
        async () => receipts === index + 1 && batch.every((c) => workers.has(c)) && (await idle()),
        `batch ${index + 1} launched and parent idle after ${index} automatic deliveries`,
      );
      // Release both ninth-batch streams together, after both are open.
      for (const check of batch) {
        workers.get(check)();
        workers.set(check, null); // Keep the identity to reject a late duplicate worker.
      }
    }
    const expected = summary(checks.map((c) => c.report));
    const messages = await until(async () => {
      if (received.length !== batches.length || !(await idle())) return false;
      const { session } = (await invoke("sessionGet", { id: sessionId })).data;
      const parent = session.messages.filter((m) => !m.parentToolCallId);
      return parent.some((m) => m.role === "assistant" && m.content === expected) && parent;
    }, "the parent summarized every finding from its actual model inputs");
    assert.deepEqual(userTexts(messages), [prompt]);
    const tools = messages.filter((m) => m.role === "tool");
    const tasks = tools.filter((m) => m.toolName === "Task");
    const rows = tools.filter((m) => m.toolName === "TaskReport");
    assert.equal(tasks.length, 41);
    assert.equal(rows.length, 40);
    assert.ok(rows.every((row) => row.turnId && row.toolStatus === "success"));
    assert.equal(new Set(rows.map((m) => m.turnId)).size, 40);
    assert.deepEqual(rows.map((m) => parseReports(m.toolResult.content[0].text)), received);
    const items = received.flat();
    const ids = items.map((r) => r.delegationId);
    assert.equal(new Set(ids).size, 41);
    for (const check of checks) {
      const task = tasks.find((m) => m.toolCallId === check.id);
      const result = items.find((r) => r.report === check.report);
      assert.equal(result.reportKind, "final");
      assert.equal(task.toolResult.details.status, "completed");
      assert.equal(task.toolResult.details.delegationId, result.delegationId);
    }
    const answers = messages.filter((m) => m.role === "assistant");
    assert.equal(answers.filter((m) => m.content === expected).length, 1);
    assert.equal(answers.at(-1).content, expected);
    assert.equal(answers.at(-1).turnId, rows.at(-1).turnId);
    const completed = await until(async () => {
      const snapshot = (await invoke("subagentsList", sessionId)).data;
      return snapshot.pendingDeliveryCount === 0 && snapshot.subagents.length === 41 &&
        snapshot.subagents.every((s) => s.status === "completed") && snapshot.subagents;
    }, "all 41 successful deliveries acknowledged");
    assert.deepEqual(completed.map((s) => s.delegationId).sort(), ids.sort());
  }
  return { respond, run };
}
