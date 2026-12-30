import assert from "node:assert/strict";

export function createInterruptionScenario() {
  const original = "Interrupt parent fixture";
  const promoted = "Prioritized independent question";
  const removed = "Deleted follow-up";
  const pending = "Keep this request open until restart";
  const restored = "Recover this queued question once";
  const workers = new Map();
  let parentBlocked = false;
  let restartBlocked = false;
  let restoredCount = 0;
  let restartSession;

  function respond(messages, send) {
    const user = JSON.stringify(messages.findLast(row => row.role === "user")?.content);
    const tail = messages.at(-1);
    if (user?.includes(removed)) assert.fail("a removed row was dispatched");
    if (user?.includes(restored)) {
      assert.equal(++restoredCount, 1);
      send({ content: "Processed the restored row." });
    } else if (user?.includes(pending)) {
      restartBlocked = true;
    } else if (user?.includes("Interrupt worker")) {
      const name = user.includes("worker one") ? "one" : "two";
      assert.ok(!workers.has(name));
      workers.set(name, () => send({ content: `Finished worker ${name}.` }));
    } else if (user?.includes(original) || user?.includes(promoted)) {
      if (tail.tool_call_id?.startsWith("subagent-completion-")) {
        send({ content: String(tail.content).includes("Finished worker two.") ? "Original answer delivered." : "Worker one stopped." });
      } else if (user.includes(promoted)) {
        send({ content: "Independent answer." });
      } else if (tail.role === "user") {
        send({ tool_calls: ["one", "two"].map((name, index) => ({ index, type: "function", id: `interrupt_${name}`,
          function: { name: "Task", arguments: JSON.stringify({ agent: "explorer", task: `Interrupt worker ${name}`, description: name }) } })) });
      } else {
        parentBlocked = true;
      }
    } else return false;
    return true;
  }

  async function create({ invoke, workspace, setup }) {
    const response = await invoke("sessionCreate", { title: "Request interruption", mode: "agent", projectPath: workspace,
      providerId: setup.providerId, modelId: setup.modelId, thinkingLevel: "medium" });
    return response.data.session.id;
  }

  async function run(context) {
    const { invoke, page, until, completions } = context;
    const sessionId = await create(context);
    const rows = async () => (await invoke("sessionGet", { id: sessionId })).data.session.messages;
    const busy = async () => (await invoke("sessionList", {})).data.runningSessionIds.includes(sessionId);
    const idle = async () => !(await invoke("agentGetStatus", sessionId)).data.status.isRunning;
    const pane = `document.querySelector('[data-session-pane="${sessionId}"]')`;
    await page.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
    assert.ok((await invoke("agentPrompt", { sessionId, content: original })).ok);
    await until(() => parentBlocked && workers.size === 2, "parent paused with two live workers");
    const root = (await rows()).find(row => row.role === "user").turnId;
    // The turn is still running, so its first reply may not be stored yet.
    let spent;
    await until(async () => (spent = (await rows()).find(row => row.role === "assistant" && row.usage && !row.parentToolCallId)), "first reply stored");
    assert.equal(spent.usage.totalTokens, 5);
    const queued = await invoke("agentQueuePush", { sessionId, content: removed });
    const abort = await invoke("agentAbort", { sessionId, scope: "turn", turnId: root });
    assert.equal(abort.data.requestPending, true);
    await until(idle, "foreground aborted without losing workers");
    assert.equal(await busy(), true);
    assert.equal((await invoke("agentQueueList", { sessionId })).data.entries[0].id, queued.data.id);
    assert.ok((await invoke("agentQueueRemove", { turnId: queued.data.id })).ok);
    const next = await invoke("agentQueuePush", { sessionId, content: promoted });
    assert.ok((await invoke("agentQueuePrioritize", { turnId: next.data.id })).ok);
    await until(async () => await idle() && (await rows()).some(row => row.content === "Independent answer."), "explicit promotion despite pending A");
    await until(() => page.evaluate(`${pane}?.querySelectorAll('.message-row.assistant-turn').length === 2 &&
      ${pane}.querySelectorAll('.message-row.assistant-turn')[1].querySelector('.turn-usage-total')?.textContent === '5' &&
      ${pane}.querySelectorAll('.message-row.assistant-turn')[0].querySelector('.turn-process.active') !== null`), "only A is live after B ends");
    const active = (await invoke("subagentsList", sessionId)).data.subagents;
    assert.equal(active.filter(row => row.status === "running").length, 2);
    const first = active.find(row => row.parentToolCallId === "interrupt_one");
    assert.ok((await invoke("agentStopSubagents", { sessionId, delegationIds: [first.delegationId] })).ok);
    await until(async () => await idle() && (await rows()).some(row => row.content === "Worker one stopped."), "single stopped report processed");
    assert.equal(await busy(), true);
    assert.equal((await completions(sessionId)).length, 0);
    workers.get("two")();
    await until(async () => !(await busy()) && (await rows()).some(row => row.content === "Original answer delivered."), "original answer after B");
    const history = await rows();
    assert.deepEqual(history.filter(row => row.role === "user").map(row => row.content), [original, promoted]);
    assert.deepEqual(history.filter(row => row.toolName === "TaskReport").map(row => row.toolResult.details.requestId), [root, root]);
    assert.deepEqual(history.find(row => row.id === spent.id).usage, spent.usage);
    assert.equal((await completions(sessionId)).length, 1);
    await until(async () => {
      const segments = await page.evaluate(`Array.from(${pane}.querySelectorAll('.message-row.assistant-turn'), row => ({
        totals: Array.from(row.querySelectorAll('.turn-usage-total'), total => total.textContent),
        original: row.innerText.includes('Original answer delivered.'), independent: row.innerText.includes('Independent answer.')
      }))`);
      assert.deepEqual(segments, [
        { totals: [], original: false, independent: false },
        { totals: ["5"], original: false, independent: true },
        { totals: ["15"], original: true, independent: false },
      ]);
      return true;
    }, "A, B, resumed A stay chronological with one total per request");
  }

  async function prepareRestart(context) {
    restartSession = await create(context);
    const { invoke, until } = context;
    assert.ok((await invoke("agentPrompt", { sessionId: restartSession, content: pending })).ok);
    await until(() => restartBlocked, "active parent before restart");
    const row = await invoke("agentQueuePush", { sessionId: restartSession, content: restored });
    assert.equal(row.data.position, 1);
  }

  async function verifyRestart({ invoke, until }) {
    const entries = async attach => (await invoke("agentQueueList", { sessionId: restartSession, attach })).data.entries;
    assert.deepEqual((await entries(false)).map(row => row.content), [restored]);
    assert.equal(restoredCount, 0);
    await entries(true);
    await until(async () => restoredCount === 1 && (await entries(false)).length === 0 &&
      (await invoke("sessionGet", { id: restartSession })).data.session.messages.some(row => row.content === "Processed the restored row."), "controller attached to restored queue");
    await entries(true);
    assert.equal(restoredCount, 1);
  }
  return { respond, run, prepareRestart, verifyRestart };
}
