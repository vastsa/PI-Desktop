import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { catalogs } from "../../packages/i18n/dist/index.js";

export function shellScenario(daemon) {
  const label = daemon ? "resident" : "breaker";
  const prompt = `Start the ${label} shell scenario`;
  const followUp = `Follow up after ${label}`;
  let releaseAnswer;
  let started = 0;
  let answered = 0;

  function respond(messages, send) {
    const user = JSON.stringify(messages.findLast(row => row.role === "user")?.content);
    if (user?.includes(followUp)) {
      assert.equal(++answered, 1);
      send({ content: `Answered ${label} follow-up.` });
      return true;
    }
    if (!user?.includes(prompt)) return false;
    const tail = messages.at(-1);
    if (tail.role === "user" || tail.tool_call_id?.startsWith("background-completion-")) {
      if (started) assert.match(tail.content, new RegExp(`failure-${started}`));
      assert.ok(++started <= (daemon ? 1 : 4), "unexpected extra automatic turn");
      send({ tool_calls: [{ index: 0, id: `${label}_${started}`, type: "function", function: {
        name: "Bash", arguments: JSON.stringify({ command: `node ${label}.cjs ${started}`, ...(daemon ? { runInBackground: true } : {}) }),
      } }] });
    } else {
      assert.equal(tail.tool_call_id, `${label}_${started}`);
      assert.match(tail.content, daemon ? /on_failure/ : /on_settle/);
      if (daemon) releaseAnswer = () => send({ content: "Server is ready." });
      else send({ content: `Waiting for job ${started}.` });
    }
    return true;
  }

  async function run({ invoke, page, until, completions, workspace, setup }) {
    await writeFile(join(workspace, `${label}.cjs`), `const fs = require('fs');
      const stage = process.argv[2];
      const poll = setInterval(() => {
        if (!fs.existsSync('${label}-release-' + stage)) return;
        clearInterval(poll);
        ${daemon ? "console.log('shutdown')" : "console.error('failure-' + stage); process.exitCode = 17"};
      }, 50);`);
    const created = await invoke("sessionCreate", { title: label, mode: "agent", projectPath: workspace,
      providerId: setup.providerId, modelId: setup.modelId, thinkingLevel: "medium" });
    const sessionId = created.data.session.id;
    const rows = async () => (await invoke("sessionGet", { id: sessionId })).data.session.messages;
    const running = async () => (await invoke("sessionList", {})).data.runningSessionIds.includes(sessionId);
    const jobs = async () => (await invoke("backgroundTasksList")).data.tasks.filter(task => task.sessionId === sessionId);
    const release = stage => writeFile(join(workspace, `${label}-release-${stage}`), "ready");
    assert.ok((await invoke("sessionConfigure", sessionId, { mode: "agent", permissionMode: "auto" })).ok);
    await page.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
    assert.ok((await invoke("agentPrompt", { sessionId, content: prompt })).ok);
    for (let stage = 1; stage <= (daemon ? 1 : 4); stage++) {
      await until(async () => daemon ? !!releaseAnswer :
        !(await invoke("agentGetStatus", sessionId)).data.status.isRunning &&
        (await rows()).some(row => row.content === `Waiting for job ${stage}.`), `${label} stage ${stage}`, 90000);
      if (stage === 1) assert.ok((await invoke("agentQueuePush", { sessionId, content: followUp })).ok);
      assert.equal((await jobs()).filter(task => task.state === "running").length, 1);
      assert.equal(await running(), true);
      assert.equal((await completions(sessionId)).length, 0);
      assert.equal((await invoke("agentQueueList", { sessionId })).data.entries.length, 1);
      assert.equal(answered, 0);
      if (daemon) releaseAnswer();
      else await release(stage);
    }
    await until(async () => answered === 1 && !(await running()) && (await completions(sessionId)).length === 1, `${label} FIFO drain`);
    if (daemon) {
      assert.equal((await jobs())[0].state, "running");
      await release(1);
      await until(async () => (await jobs())[0].continuation === "cancelled", "normal daemon shutdown revokes delivery");
      assert.equal((await jobs())[0].exitCode, 0);
    } else {
      const warnings = Object.values(catalogs).map(catalog => catalog.taskDock.toastCircuitBreakerTripped);
      await until(() => page.evaluate(`Array.from(document.querySelectorAll('.toast-message'))
        .filter(node => node.getClientRects().length && ${JSON.stringify(warnings)}.includes(node.textContent)).length === 1`), "one visible breaker warning");
      assert.equal((await jobs()).filter(task => task.state === "failed" && task.exitCode === 17).length, 4);
      assert.equal((await jobs()).filter(task => task.continuation === "failed").length, 1);
    }
    const history = await rows();
    const reports = history.filter(row => row.toolResult?.details?.automaticBackgroundCompletion);
    assert.equal(reports.length, daemon ? 0 : 3);
    assert.ok(reports.every(row => row.toolResult.details.job.exitCode === 17 &&
      row.toolResult.details.requestId === history.find(item => item.role === "user").turnId));
    assert.deepEqual((await completions(sessionId)).map(item => item.turnId),
      [history.find(row => row.content === `Answered ${label} follow-up.`).turnId]);
    assert.equal((await invoke("agentQueueList", { sessionId })).data.entries.length, 0);
    const pane = `document.querySelector('[data-session-pane="${sessionId}"]')`;
    await until(() => page.evaluate(`${pane}.querySelectorAll('.message-row.assistant-turn').length === 2 &&
      ${pane}.querySelectorAll('.turn-usage-total').length === 2`), `${label} separate request totals`);
    const totals = await page.evaluate(`Array.from(${pane}.querySelectorAll('.turn-usage-total'), node => node.textContent)`);
    assert.deepEqual(totals, [daemon ? "10" : "40", "5"]);
  }
  return { run, respond };
}
