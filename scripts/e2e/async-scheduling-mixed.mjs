import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export function createMixedScenario() {
  const workers = new Map();
  const processed = [];
  const prompt = "Run the mixed request fixture";
  const workersByName = ["north", "south", "west"];
  const followUps = ["mixed follow-up B", "mixed follow-up C"];
  const final = "Integrated all three reports and the shell result.";
  const tool = (name, id, args, index = 0) => ({ index, id, type: "function",
    function: { name, arguments: JSON.stringify(args) } });

  function respond(messages, send) {
    const lastUser = JSON.stringify(messages.findLast(row => row.role === "user")?.content);
    const worker = workersByName.find(name => lastUser?.includes(`Mixed worker ${name}`));
    if (worker) {
      assert.ok(!workers.has(worker), `duplicate ${worker} worker`);
      workers.set(worker, () => send({ content: `Finding from ${worker}.` }));
      return true;
    }
    const next = followUps.find(label => lastUser?.includes(label));
    if (next) {
      assert.equal(next, followUps[processed.length]);
      assert.ok(messages.some(row => row.role === "assistant" && JSON.stringify(row.content).includes(final)));
      processed.push(next);
      send({ content: `Handled ${next}.` });
      return true;
    }
    if (!lastUser?.includes(prompt)) return false;
    const tail = messages.at(-1);
    if (tail.role === "user") {
      send({ tool_calls: workersByName.map((name, index) => tool("Task", `mixed_${name}`,
        { agent: "explorer", task: `Mixed worker ${name}`, description: name }, index)) });
    } else if (tail.tool_call_id?.startsWith("mixed_")) {
      send({ tool_calls: [tool("Bash", "finite_shell", { command: "node mixed.cjs" })] });
    } else if (tail.tool_call_id === "finite_shell") {
      assert.match(tail.content, /on_settle/);
      send({ content: "Waiting for shell and workers." });
    } else if (tail.tool_call_id?.startsWith("background-completion-")) {
      assert.match(tail.content, /mixed-shell-done/);
      for (const name of workersByName) assert.ok(messages.some(row => row.role === "tool" && String(row.content).includes(`Finding from ${name}.`)));
      send({ content: final });
    } else {
      const name = workersByName.find(label => String(tail.content).includes(`Finding from ${label}.`));
      assert.ok(name, `expected a worker report: ${tail.tool_call_id}`);
      send({ content: `Processed ${name}.` });
    }
    return true;
  }

  async function run({ invoke, page, until, completions, workspace, setup }) {
    await writeFile(join(workspace, "mixed.cjs"), `const fs=require('fs');const poll=setInterval(()=>{if(fs.existsSync('mixed-release')){clearInterval(poll);console.log('mixed-shell-done')}},50)`);
    const created = await invoke("sessionCreate", { title: "Mixed work", mode: "agent", projectPath: workspace,
      providerId: setup.providerId, modelId: setup.modelId, thinkingLevel: "medium" });
    const sessionId = created.data.session.id;
    const rows = async () => (await invoke("sessionGet", { id: sessionId })).data.session.messages;
    const running = async () => (await invoke("sessionList", {})).data.runningSessionIds.includes(sessionId);
    const idle = async () => !(await invoke("agentGetStatus", sessionId)).data.status.isRunning;
    assert.ok((await invoke("sessionConfigure", sessionId, { mode: "agent", permissionMode: "auto" })).ok);
    await page.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
    assert.ok((await invoke("agentPrompt", { sessionId, content: prompt })).ok);
    await until(async () => workers.size === 3 && await idle() && (await rows()).some(row => row.toolCallId === "finite_shell"), "three workers and yielded Bash", 90000);
    for (const content of followUps) assert.ok((await invoke("agentQueuePush", { sessionId, content })).ok);
    for (const name of workersByName) {
      workers.get(name)();
      await until(async () => await idle() && (await rows()).some(row => row.content === `Processed ${name}.`), `processed ${name}`);
      assert.equal(await running(), true);
      assert.equal((await completions(sessionId)).length, 0);
      assert.deepEqual(processed, []);
      assert.equal((await invoke("agentQueueList", { sessionId })).data.entries.length, 2);
      assert.deepEqual((await invoke("sessionList", {})).data.requestTurnIds[sessionId], [(await rows()).find(row => row.role === "user").turnId]);
    }
    await writeFile(join(workspace, "mixed-release"), "ready");
    await until(async () => processed.length === 2 && !(await running()) && (await completions(sessionId)).length === 1, "two dependent requests complete");
    const history = await rows();
    const receipts = history.filter(row => row.toolResult?.details?.requestId);
    assert.equal(receipts.length, 4);
    assert.ok(receipts.every(row => row.toolResult.details.requestId === history.find(row => row.role === "user").turnId));
    assert.equal((await completions(sessionId))[0].turnId, history.find(row => row.content === "Handled mixed follow-up C.").turnId);
    assert.deepEqual(processed, followUps);
    const pane = `document.querySelector('[data-session-pane="${sessionId}"]')`;
    await until(() => page.evaluate(`${pane}.querySelectorAll('.message-row.assistant-turn').length === 3 &&
      ${pane}.querySelectorAll('.turn-process').length === 1 && ${pane}.innerText.includes('${final}')`), "one mixed group and two independent answers");
    const totals = await page.evaluate(`Array.from(${pane}.querySelectorAll('.message-row.assistant-turn > .message-col .turn-usage-total'), node => node.textContent)`);
    assert.deepEqual(totals, ["35", "5", "5"]);
  }
  return { run, respond };
}
