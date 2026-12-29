import assert from "node:assert/strict";

// Drive the real composer, not a mock approval callback. Only a received
// TaskReport can trigger the next request, including the two gated requests.
export function createRetryScenario() {
  const prompt = "Review the truncated samples and request another attempt until declined.";
  const done = "Retry declined. Four partial results retained.";
  const reports = [];
  let workers = 0;
  let receipts = 0;
  let denied = 0;
  function respond(messages, send) {
    const users = messages.filter(m => m.role === "user");
    const sample = JSON.stringify(users.at(-1)?.content).match(/Inspect retry sample (\d+)/);
    if (sample) {
      assert.equal(Number(sample[1]), ++workers);
      assert.ok(workers <= 4, "declined work must never start");
      send({ content: `Partial result ${workers}` }, "length");
      return true;
    }
    if (!JSON.stringify(users).includes(prompt)) return false;
    assert.equal(users.length, 1);
    const last = messages.at(-1);
    if (last.role === "tool" && last.tool_call_id.startsWith("attempt_")) {
      assert.equal(last.tool_call_id, `attempt_${reports.length + 1}`);
      if (reports.length === 4) {
        assert.match(last.content, /SUBAGENT_RETRY_NOT_APPROVED/);
        denied++;
        send({ content: done });
      } else {
        assert.match(last.content, /started/);
        send({ content: `Attempt ${++receipts} running.` });
      }
      return true;
    }
    if (last.role === "tool") {
      const item = JSON.parse(last.content.trim().split("\n").at(-1));
      assert.equal(receipts, reports.length + 1);
      assert.equal(item.status, "failed");
      assert.equal(item.reportKind, "partial");
      assert.equal(item.report, `Partial result ${receipts}`);
      assert.equal(item.error.code, "SUBAGENT_OUTPUT_TRUNCATED");
      assert.equal(item.error.resumeId, item.delegationId);
      assert.equal(item.error.charactersProduced, item.report.length);
      assert.ok(!reports.some(r => r.delegationId === item.delegationId));
      reports.push(item);
    } else {
      assert.equal(last.role, "user");
      assert.equal(workers, 0);
    }
    const number = reports.length + 1;
    const task = `Inspect retry sample ${number}`;
    send({ tool_calls: [{ index: 0, id: `attempt_${number}`, type: "function",
      function: { name: "Task", arguments: JSON.stringify({ agent: "explorer", task, description: task,
        resume: reports[0]?.delegationId }) } }] });
    return true;
  }
  async function run({ invoke, page, sessionId, until }) {
    assert.equal((await invoke("agentPrompt", { sessionId, content: prompt })).ok, true);
    for (const [count, choice] of [[3, 1], [4, 0]]) {
      const question = await until(() => page.evaluate(`document.querySelector('.asktool-question')?.textContent`),
        `visible retry confirmation after failure ${count}`);
      assert.equal(workers, count);
      assert.equal(reports.length, count);
      assert.ok(question.includes(reports.at(-1).delegationId), question);
      assert.ok(question.includes(`${count} times`), question);
      await page.evaluate(`document.querySelectorAll('.asktool-option')[${choice}].click()`);
      await until(() => page.evaluate(`!!document.querySelector('.asktool-option.selected')`), "option selected");
      await page.evaluate(`document.querySelector('.asktool-card-header-actions button:last-child').click()`);
      await until(() => choice ? workers === 4 : denied === 1, "decision reached provider");
    }
    const history = await until(async () => {
      const rows = (await invoke("sessionGet", { id: sessionId })).data.session.messages.filter(m => !m.parentToolCallId);
      return rows.some(m => m.role === "assistant" && m.content === done) && rows;
    }, "parent receives synchronous refusal");
    assert.equal(history.filter(m => m.role === "user").length, 1);
    const tasks = history.filter(m => m.toolName === "Task" && m.role === "tool");
    assert.equal(tasks.length, 5);
    assert.equal(tasks.at(-1).toolResult.details.errorCode, "SUBAGENT_RETRY_NOT_APPROVED");
    assert.equal(history.filter(m => m.toolName === "TaskReport" && m.role === "tool").length, 4);
    for (const [i, item] of reports.entries()) {
      const row = tasks[i].toolResult.details;
      assert.equal(row.delegationId, item.delegationId);
      assert.equal(row.status, item.status);
      assert.equal(row.report, item.report);
      assert.equal(row.reportKind, item.reportKind);
    }
    const snapshot = (await invoke("subagentsList", sessionId)).data;
    assert.equal(snapshot.pendingDeliveryCount, 0);
    assert.equal(snapshot.subagents.length, 4);
    assert.equal(workers, 4);
    assert.equal(denied, 1);
  }
  return { respond, run };
}
