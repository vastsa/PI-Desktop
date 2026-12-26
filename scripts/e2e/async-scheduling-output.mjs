import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const producer = `const fs = require('node:fs');
const [label, symbol, size] = process.argv.slice(2);
let sent = 0;
const batch = Math.ceil(Number(size) / 256);
const tick = () => {
  if (!fs.existsSync(label + '-start')) return setTimeout(tick, 10);
  if (sent < Number(size)) {
    const length = Math.min(batch, Number(size) - sent);
    sent += length;
    const next = () => setTimeout(tick, 8);
    if (process.stdout.write(symbol.repeat(length - 1) + '\\n')) next();
    else process.stdout.once('drain', next);
    return;
  }
  if (!fs.existsSync(label + '-release')) return setTimeout(tick, 10);
  if (sent) process.stderr.write('end-' + symbol);
};
fs.appendFileSync(label + '-started', symbol);
tick();`;

const call = (name, id, args, index = 0) => ({ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const identity = session => session.messages.map(row => [row.id, row.turnId, row.usage?.totalTokens,
  row.usage?.operations?.map(operation => operation.operationId)]);

function foregroundScenario() {
  let pending;
  function respond(messages, send) {
    if (!pending) return false;
    const { approval, correction } = pending;
    const user = JSON.stringify(messages.findLast(row => row.role === "user")?.content);
    if (user.includes(correction)) {
      assert.ok(!pending.consumed);
      pending.consumed = true;
      const results = messages.filter(row => row.role === "tool");
      assert.deepEqual(results.map(row => row.tool_call_id), approval ? ["proposed"] : ["started", "obsolete"]);
      if (!approval) assert.match(results[0].content, /completed-foreground/);
      assert.match(results.at(-1).content, /Skipped because new user input is waiting/);
      send({ content: "Applied correction." });
    } else {
      assert.ok(user.includes("Check admission"));
      send({ tool_calls: approval ? [call("Write", "proposed", { path: "obsolete.txt", content: "obsolete" })] : [
        call("Bash", "started", { command: "node foreground.cjs" }),
        call("Bash", "obsolete", { command: "echo unexpected > obsolete.txt" }, 1),
      ] });
    }
    return true;
  }

  async function run({ rpc, page, until, workspace, setup, session }) {
    await writeFile(join(workspace, "foreground.cjs"), `const fs = require('node:fs');
      fs.writeFileSync('foreground-started', 'ready');
      const poll = setInterval(() => {
        if (!fs.existsSync('foreground-release')) return;
        clearInterval(poll);
        console.log('completed-foreground');
      }, 10);`);
    for (const approval of [false, true]) {
      const correction = approval ? "Skip approval" : "Wait for this command";
      pending = { approval, correction };
      const sessionId = (await rpc("sessionCreate", { title: correction, mode: "agent", projectPath: workspace,
        providerId: setup.providerId, modelId: setup.modelId, thinkingLevel: "medium" })).session.id;
      await rpc("sessionConfigure", sessionId, { mode: "agent", permissionMode: approval ? "ask" : "auto" });
      await page.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
      await rpc("agentPrompt", { sessionId, content: "Check admission" });
      const permission = () => page.evaluate(`!!document.querySelector('.permission-card')`);
      await until(approval ? permission : () => existsSync(join(workspace, "foreground-started")), "real tool boundary");
      const expectedTurnId = (await rpc("agentGetStatus", sessionId)).status.currentTurnId;
      assert.ok((await rpc("agentSteer", { sessionId, expectedTurnId, content: correction })).accepted);
      if (!approval) {
        await until(async () => (await session(sessionId)).messages.some(row => row.content === correction), "persist before exit");
        assert.ok(!pending.consumed);
        assert.equal((await rpc("agentGetStatus", sessionId)).status.activity?.phase, "steering-pending");
        await writeFile(join(workspace, "foreground-release"), "release");
      }
      await until(async () => pending.consumed && (await session(sessionId)).messages.some(row => row.content === "Applied correction."), "paired results");
      assert.equal(await permission(), false);
      assert.ok(!existsSync(join(workspace, "obsolete.txt")));
      const rows = (await session(sessionId)).messages;
      assert.equal(rows.filter(row => row.toolResult?.details?.steeringSkipped).length, 1);
      assert.equal(rows.filter(row => row.content === correction && row.turnId === expectedTurnId).length, 1);
      pending = undefined;
    }
    console.log("PASS foreground WAIT, sequential SKIP and pending approval revocation with paired results");
  }
  return { respond, run };
}

export function outputPressureScenario() {
  let active;
  const restored = [];
  const foreground = foregroundScenario();

  function respond(messages, send) {
    if (!active) return foreground.respond(messages, send);
    const sample = active;
    const serialized = JSON.stringify(messages);
    const users = messages.filter(row => row.role === "user").map(row => JSON.stringify(row.content));
    if (serialized.includes("structured context checkpoint summary")) {
      assert.ok(sample.compact && !sample.summary);
      sample.summary = () => send({ content: "Checkpoint: log readers are independent. Continue the requested checks." });
    } else if (users.at(-1)?.includes("Prepare checkpoint history")) {
      send({ content: "A prior build completed with no errors.\n".repeat(3300) });
    } else if (sample.summary) {
      assert.ok(serialized.includes("Checkpoint: log readers"));
      assert.equal(users.filter(text => text.includes(sample.late)).length, 1);
      assert.ok(!sample.resumed);
      sample.resumed = true;
      send({ content: sample.answer });
    } else if (users.some(text => text.includes(sample.direct))) {
      assert.equal(sample.consumed, undefined);
      sample.consumed = performance.now();
      assert.deepEqual(users.filter(text => text.includes(sample.direct) || text.includes(sample.promoted))
        .map(text => text.includes(sample.direct) ? "direct" : "promoted"), ["direct", "promoted"]);
      assert.ok(!serialized.includes(sample.keep));
      if (sample.compact) send({ tool_calls: [call("new_context", "checkpoint", {})] });
      else send({ content: sample.answer });
    } else if (messages.at(-1).role === "tool") {
      assert.ok(!sample.release);
      assert.equal(messages.filter(row => row.role === "tool" && row.tool_call_id?.startsWith("logger_")).length, sample.symbols.length);
      sample.release = () => send({ content: "Background loggers are active." });
    } else {
      assert.ok(users.at(-1).includes(sample.label));
      send({ tool_calls: sample.symbols.map((symbol, index) => call("Bash", `logger_${symbol}`, {
        command: `node writer.cjs ${sample.label} ${symbol} ${sample.bytes}`, runInBackground: true,
      }, index)) });
    }
    return true;
  }

  async function run({ invoke, page, until, workspace, setup, restart }) {
    await writeFile(join(workspace, "writer.cjs"), producer);
    const rpc = async (channel, ...params) => {
      const result = await invoke(channel, ...params);
      assert.ok(result.ok, `${channel}: ${JSON.stringify(result.error)}`);
      return result.data;
    };
    const session = async id => (await rpc("sessionGet", { id })).session;
    await foreground.run({ rpc, page, until, workspace, setup, session });
    const jobs = async id => (await rpc("backgroundTasksList")).tasks.filter(task => task.sessionId === id);
    const visible = selector => `Array.from(document.querySelectorAll('${selector}')).filter(node => node.getClientRects().length)`;
    const editor = `${visible(".composer-input")}[0]`;
    const enter = async () => {
      for (const type of ["keyDown", "keyUp"]) await page.call("Input.dispatchKeyEvent", {
        type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 1,
      });
    };
    for (const [label, bytes, compact] of [["silent", 0], ["small", 100 * 1024], ["medium", 1024 ** 2],
      ["large", 10 * 1024 ** 2], ["combined", 10 * 1024 ** 2, true]]) {
      const sample = { label, bytes, compact, symbols: compact ? ["X", "Y"] : ["X"],
        direct: `Direct-${label}`, promoted: `Promote-${label}`, keep: `Keep-${label}`, late: `During-checkpoint-${label}`,
        answer: `Done-${label}` };
      active = sample;
      const sessionId = (await rpc("sessionCreate", { title: label, mode: "agent", projectPath: workspace,
        providerId: setup.providerId, modelId: setup.modelId, thinkingLevel: "medium" })).session.id;
      await rpc("sessionConfigure", sessionId, { mode: "agent", permissionMode: "auto" });
      await page.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
      const pane = `document.querySelector('[data-session-pane="${sessionId}"][data-visible="true"]')`;
      const mark = name => writeFile(join(workspace, `${label}-${name}`), "go");
      if (compact) {
        await rpc("agentPrompt", { sessionId, content: "Prepare checkpoint history" });
        await until(async () => !(await rpc("sessionList", {})).runningSessionIds.includes(sessionId) &&
          (await session(sessionId)).messages.some(row => row.role === "assistant" && row.content.includes("prior build")), "history available for compaction");
      }
      await rpc("agentPrompt", { sessionId, content: `Start ${label} loggers.` });
      await until(async () => sample.release && (await jobs(sessionId)).length === sample.symbols.length &&
        existsSync(join(workspace, `${label}-started`)), `active loggers for ${label}`);
      const taskList = await jobs(sessionId);
      const first = taskList[0];
      const output = async (task, stdoutOffset) => rpc("backgroundTasksOutput", { id: task.id, stdoutOffset });
      const queue = async () => (await rpc("agentQueueList", { sessionId })).entries;
      const kept = await rpc("agentQueuePush", { sessionId, content: sample.keep });
      await rpc("agentQueuePush", { sessionId, content: sample.promoted });
      await until(() => page.evaluate(`${visible(".composer-queued-prompt-send-now")}.length === 2 && !!${visible(".dock-header-main")}[0]`), "queue and dock");
      await page.evaluate(`${visible(".dock-header-main[aria-expanded=false]")}[0]?.click()`);
      await until(() => page.evaluate(`!!${visible(".task-main")}[0]`), "task row");
      await page.evaluate(`${visible(".task-main")}[0].click()`);
      await mark("start");
      if (bytes) await until(() => page.evaluate(`${visible(".task-output")}[0]?.textContent.includes('XXXXX') || ${visible(".task-output")}[0]?.textContent.includes('YYYYY')`), "live dock output");
      await page.evaluate(`${editor}.focus()`);
      const initial = await output(first, 0);
      assert.ok(!bytes || initial.stdoutOffset > 0 && initial.stdoutOffset < bytes, "sample must start while streaming");
      const log = `${visible(".task-output")}[0]`;
      if (bytes) {
        await page.evaluate(`${log}.scrollTop = 0`);
        await until(() => page.evaluate(`!!${visible(".task-output-follow")}[0]`), "read older output");
      }
      const start = performance.now();
      const elapsed = () => Math.round(performance.now() - start);
      await page.call("Input.insertText", { text: sample.direct });
      assert.equal(await page.evaluate(`${editor}.textContent`), sample.direct);
      const inputMs = elapsed();
      await enter();
      const echo = async text => until(() => page.evaluate(`Array.from(${pane}.querySelectorAll('.message-row.user')).some(row => row.innerText.includes(${JSON.stringify(text)}))`), text);
      const persisted = async text => until(async () => (await session(sessionId)).messages.find(row => row.steering && row.content === text), `persist ${text}`);
      const [echoMs, storedMs] = await Promise.all([echo(sample.direct).then(elapsed), persisted(sample.direct).then(elapsed)]);
      assert.ok(await page.evaluate(`document.activeElement === ${editor}`), "logging must not steal composer focus");
      const click = elapsed();
      await page.evaluate(`(() => { const button = ${visible(".composer-queued-prompt-send-now")}[1]; button.click(); button.click(); })()`);
      const [queueEchoMs, queueStoredMs] = await Promise.all([echo(sample.promoted).then(elapsed), persisted(sample.promoted).then(elapsed)]);
      await until(async () => (await queue()).length === 1, "only promoted input consumed");
      assert.deepEqual((await queue()).map(row => row.id), [kept.id]);
      await rpc("agentQueueRemove", { turnId: kept.id });
      assert.equal(sample.consumed, undefined);
      const release = elapsed();
      sample.release();
      await until(() => sample.consumed, "next request consumes both corrections");
      if (compact) {
        await until(() => sample.summary, "summary request");
        const expectedTurnId = (await rpc("agentGetStatus", sessionId)).status.currentTurnId;
        assert.ok((await rpc("agentSteer", { sessionId, expectedTurnId, content: sample.late })).accepted);
        await persisted(sample.late);
        sample.summary();
      }
      await until(async () => (await session(sessionId)).messages.some(row => row.content === sample.answer), "answer");
      const live = await output(first, initial.stdoutOffset);
      assert.ok(!bytes || live.stdoutOffset > initial.stdoutOffset);
      assert.ok((await jobs(sessionId)).every(task => task.state === "running"));
      assert.ok(!compact || sample.resumed);
      console.log("OUTPUT_PRESSURE", JSON.stringify({ label, bytes, tasks: taskList.length, inputMs, echoMs, storedMs,
        queueEchoMs: queueEchoMs - click, queueStoredMs: queueStoredMs - click, requestMs: Math.round(sample.consumed - start),
        afterReleaseMs: Math.round(sample.consumed - start) - release }));
      for (const task of taskList) await until(async () => (await output(task, bytes)).stdoutOffset === bytes, "all bytes produced");
      if (bytes) assert.equal(await page.evaluate(`${log}.scrollTop`), 0, "output does not force follow mode");
      assert.equal(await page.evaluate(`${visible(".task-row[data-expanded=true]")}.length`), 1);
      await mark("release");
      await until(async () => (await jobs(sessionId)).every(task => task.state === "exited" && task.exitCode === 0), "normal exit");
      for (const task of taskList) {
        const result = await output(task, 0);
        const symbol = task.command.split(" ").at(-2);
        assert.equal(result.stdoutOffset, bytes);
        assert.equal(result.stderr, bytes ? `end-${symbol}` : "");
        assert.equal(result.stdoutReset, bytes > 256 * 1024);
        assert.ok(result.stdout.length <= 256 * 1024 && (!bytes || new RegExp(`^[${symbol}\\n]+$`).test(result.stdout)));
      }
      const durable = await session(sessionId);
      const users = durable.messages.filter(row => row.role === "user" && row.content !== "Prepare checkpoint history");
      assert.deepEqual(users.slice(1).map(row => row.content), [sample.direct, sample.promoted, ...(compact ? [sample.late] : [])]);
      assert.equal(new Set(users.map(row => row.id)).size, users.length);
      assert.equal(new Set(users.map(row => row.turnId)).size, 1);
      if (compact) assert.ok(durable.compaction || durable.compactions?.length);
      const operations = durable.messages.filter(row => row.role === "assistant" && row.turnId === users[0].turnId && row.usage)
        .flatMap(row => row.usage.operations ?? [row.usage]);
      assert.ok(operations.length >= (compact ? 4 : 3));
      assert.ok(operations.every(operation => operation.operationId));
      assert.equal(new Set(operations.map(operation => operation.operationId)).size, operations.length);
      const total = operations.reduce((sum, operation) => sum + operation.totalTokens, 0);
      await until(async () => {
        const rendered = await page.evaluate(`Array.from(${pane}.querySelectorAll('.message-row.assistant-turn'), row => ({
          text: row.innerText.includes(${JSON.stringify(sample.answer)}),
          tokens: row.querySelector('.turn-usage-total')?.textContent
        }))`);
        assert.equal(rendered.at(-1)?.text, true);
        assert.equal(rendered.at(-1)?.tokens, String(total));
        assert.equal(rendered.filter(row => row.tokens).length, compact ? 2 : 1);
        return true;
      }, "one displayed usage total per request agrees with stored operations");
      restored.push({ sessionId, expected: identity(durable), label, symbols: sample.symbols });
      active = undefined;
    }
    await restart();
    for (const { sessionId, expected, label, symbols } of restored) {
      assert.deepEqual(identity(await session(sessionId)), expected);
      assert.deepEqual(await jobs(sessionId), []);
      assert.deepEqual([...(await readFile(join(workspace, `${label}-started`), "utf8"))].sort(), symbols);
    }
    console.log("PASS output pressure: direct, Send now, checkpoint, isolated streams and cold restart");
  }
  return { run, respond };
}
