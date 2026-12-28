// Actual Host/process regression for foreground Bash yielding without auto delivery.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withScenario } from "./e2e/fixture.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, configureSession, createSession, endTurn } from "./e2e/session.mjs";

// Host startup uses the repository's offline marketplace fixture.
process.env.PI_DESKTOP_PLUGIN_MARKET_URL = "file:///nope/does-not-exist-catalog.json";

await withScenario("disabled-yield", async ({ host, workspace }) => {
  await host.call("settings.set", { backgroundJobContinuationEnabled: false });
  assert.equal((await host.call("settings.get")).backgroundJobContinuationEnabled, false);
  if (process.platform === "win32") {
    await host.call("settings.set", { defaultCommandShell: "cmd" });
  }
  const session = await createSession(host, workspace, "Disabled delivery fixture");
  await configureSession(host, session, "agent", "auto");
  const { effective: shell } = await host.call("commandShells.list");
  await writeFile(join(workspace, "worker.cjs"), `
const fs = require("node:fs");
const id = process.argv[2];
console.log("started-" + id);
let live = false;
const timer = setInterval(() => {
  if (!live && fs.existsSync(id + "-live")) {
    live = true;
    console.log("live-" + id);
  }
  if (fs.existsSync(id + "-release")) {
    console.log("finished-" + id);
    clearInterval(timer);
    clearTimeout(deadline);
  }
}, 50);
// Bound the baseline process even if yielding is broken.
const deadline = setTimeout(() => { clearInterval(timer); }, 18000);
`);
  const assertNoContinuation = async () => {
    const { pending, tasks } = await host.call("backgroundContinuations.list");
    assert.deepEqual(pending, []);
    assert.deepEqual(tasks, []);
  };
  const states = [];
  for (const action of ["finish", "stop", "timeout"]) {
    const turn = await beginTurn(host, session.id);
    const command = `"${process.execPath}" worker.cjs ${action}`;
    const started = performance.now();
    const launch = await host.call("tools.execute", {
      sessionId: session.id, turnId: turn, toolCallId: action, toolName: "Bash",
      mode: "agent", yieldAfterInitialWait: true,
      expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect,
      timeoutMs: action === "timeout" ? 16000 : 25000, args: { command },
    });
    const elapsedMs = Math.round(performance.now() - started);
    const listed = (await host.call("backgroundTasks.list")).tasks;
    console.log(JSON.stringify({ action, elapsedMs, state: launch.content?.state,
      backgroundTaskId: launch.content?.backgroundTaskId ?? null, taskCount: listed.length,
      delivery: launch.content?.delivery ?? null }));
    assert.equal(launch.ok, true);
    assert.equal(launch.content.state, "running", "ordinary foreground Bash must yield when delivery is disabled");
    assert.equal(launch.content.kind, "yielded");
    assert.equal(launch.content.delivery, "none");
    assert.equal(launch.content.exitCode, undefined);
    assert.match(launch.content.message, /without automatic delivery/i);
    const id = launch.content.backgroundTaskId;
    assert.ok(id);
    const row = listed.find(task => task.id === id);
    assert.equal(row?.sessionId, session.id);
    assert.equal(row?.state, "running");
    assert.equal(row?.continuation, undefined);
    await assertNoContinuation();
    await endTurn(host, turn);
    // The same running job outlives its source turn and supplies new live output
    // through the Host backgroundTasks RPC even with no automatic delivery.
    await writeFile(join(workspace, action + "-live"), "ready");
    let output;
    const liveDeadline = performance.now() + 3000;
    do {
      output = await host.call("backgroundTasks.output", { id });
      if (output.stdout.includes("live-" + action)) break;
      await delay(50);
    } while (performance.now() < liveDeadline);
    assert.equal(output.state, "running");
    assert.match(output.stdout, new RegExp("started-" + action));
    assert.match(output.stdout, new RegExp("live-" + action));
    if (action === "finish") {
      await writeFile(join(workspace, action + "-release"), "ready");
    } else if (action === "stop") {
      assert.equal((await host.call("backgroundTasks.stop", { id })).found, true);
    }
    let terminal;
    const deadline = performance.now() + 8000;
    do {
      terminal = await host.call("backgroundJobs.wait", { sessionId: session.id, id, timeoutMs: 1000 });
      if (terminal.state !== "running") break;
    } while (performance.now() < deadline);
    assert.equal(terminal.state, action === "finish" ? "exited" : action === "stop" ? "stopped" : "failed");
    assert.equal(terminal.delivery, "none");
    if (action === "finish") {
      assert.equal(terminal.exitCode, 0);
      assert.match(terminal.stdout, /finished-finish/);
    } else if (action === "timeout") {
      assert.match(terminal.stderr, /bash timed out after 16000ms and was stopped/i);
    }
    await assertNoContinuation();
    states.push({ action, state: terminal.state, delivery: terminal.delivery, liveOutput: true });
  }
  console.log(JSON.stringify({ ok: true, states }));
}, resolveHostBinary(), tmpdir());
