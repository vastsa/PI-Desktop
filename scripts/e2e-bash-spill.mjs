import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertToolFailure } from "./e2e/assert.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, configureSession, createSession, endTurn } from "./e2e/session.mjs";

const root = await mkdtemp(join(tmpdir(), "pi-bash-spill-"));
const workspace = join(root, "workspace");
const data = join(root, "data");
const host = new Host(resolveHostBinary(), data);

async function until(condition) {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    assert(Date.now() < deadline, "timed out waiting for Scratch");
    await delay(25);
  }
}

try {
  await mkdir(workspace);
  await host.start();
  const session = await createSession(host, workspace, "Foreground Bash logs");
  await configureSession(host, session, "agent", "auto");
  if (process.platform === "win32") {
    await host.call("settings.set", { defaultCommandShell: "cmd" });
  }
  const { effective: shell } = await host.call("commandShells.list");
  const turnId = await beginTurn(host, session.id);
  const dir = join(data, "scratch", session.id, "tool-output");
  const execute = (toolName, args, toolCallId = "spill-" + toolName, timeoutMs = 25_000) => host.call("tools.execute", {
    sessionId: session.id, turnId, toolCallId, mode: "agent",
    toolName, args, expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect,
    timeoutMs,
  });
  const block = ("x".repeat(1023) + "\n").repeat(5120);
  const raw = "START\n" + block + "MIDDLE_ERROR\n" + block + "FINAL\n";
  await writeFile(join(workspace, "log.txt"), raw);
  // Keep the command alive until both files are visible and growing.
  await writeFile(join(workspace, "emit.cjs"), [
    'const fs = require("node:fs");',
    'const data = fs.readFileSync("log.txt");',
    'process.stdout.write(data); process.stderr.write(data);',
    'const timer = setInterval(() => {',
    '  if (fs.existsSync("release")) clearInterval(timer);',
    '}, 25);',
  ].join("\n"));
  const running = execute("Bash", { command: "node emit.cjs" });
  await until(async () => {
    try {
      const names = await readdir(dir);
      if (names.length !== 2) return false;
      const files = await Promise.all(names.map(name => stat(join(dir, name))));
      return files.every(file => file.size > 524288);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return false;
    }
  });
  await writeFile(join(workspace, "release"), "");
  const { content } = await running;
  assert.equal(content.exitCode, 0);
  assert.equal(content.truncated, true);
  assert(content.stdout.startsWith("START") && content.stderr.endsWith("FINAL"));
  for (const preview of [content.stdout, content.stderr]) {
    assert(!preview.includes("MIDDLE_ERROR"));
    const path = preview.match(/Full output saved to (.*?) —/)?.[1];
    assert(path, "missing complete output path");
    assert((await readFile(path)).equals(Buffer.from(raw)));
  }
  const path = content.stderr.match(/Full output saved to (.*?) —/)[1];
  const grep = await execute("Grep", { path, pattern: "MIDDLE_ERROR" });
  assert(grep.ok && JSON.stringify(grep.content).includes("MIDDLE_ERROR"));
  const read = await execute("Read", { path, offset: 5121, limit: 1 });
  assert(read.ok && JSON.stringify(read.content).includes("MIDDLE_ERROR"));
  // A stopped foreground command has no result path to publish.
  await writeFile(join(workspace, "wait.cjs"),
    'process.stdout.write("z".repeat(600000)); setInterval(() => {}, 1000);');
  for (const abort of [true, false]) {
    const toolCallId = abort ? "abort" : "timeout";
    const pending = execute("Bash", { command: "node wait.cjs" }, toolCallId, abort ? 20000 : 3000);
    await until(async () => (await readdir(dir)).length === 3);
    if (abort) {
      const stopped = await host.call("tools.abort", { sessionId: session.id, toolCallId });
      assert(stopped.aborted);
    }
    assertToolFailure(await pending, abort ? "TOOL_ABORTED" : "TOOL_TIMEOUT");
    await until(async () => (await readdir(dir)).length === 2);
  }
  // Reproduce a runner error only after stdout has actually spilled.
  const prior = await readdir(dir);
  await writeFile(join(workspace, "runner.cjs"), [
    'const fs = require("node:fs");',
    'process.stdout.write("r".repeat(120000));',
    'const timer = setInterval(() => {',
    '  if (fs.existsSync("fail-runner")) {',
    '    clearInterval(timer);',
    '    process.stderr.write("PI_DESKTOP_RUNNER_ERROR\\tTOOL_FAILED\\tfixture\\n");',
    '  }',
    '}, 25);',
  ].join("\n"));
  const failed = execute("Bash", { command: "node runner.cjs" }, "runner");
  await until(async () => (await readdir(dir)).length > prior.length);
  await writeFile(join(workspace, "fail-runner"), "");
  assertToolFailure(await failed, "TOOL_FAILED");
  await until(async () => (await readdir(dir)).length === prior.length);
  assert.deepEqual((await readdir(dir)).sort(), prior.sort());
  // Replace the live file with unrelated bytes of the same length. Neither a
  // successful exit nor cancellation may publish or unlink the replacement.
  for (const abort of [false, true]) {
    const id = abort ? "swap-abort" : "swap-exit";
    const oldNames = new Set(await readdir(dir));
    await writeFile(join(workspace, id + ".cjs"), [
      'const fs = require("node:fs");',
      'process.stdout.write("r".repeat(120000));',
      'const timer = setInterval(() => {',
      '  if (fs.existsSync("' + id + '.done")) clearInterval(timer);',
      '}, 25);',
    ].join("\n"));
    const pending = execute("Bash", { command: "node " + id + ".cjs" }, id);
    let path;
    await until(async () => {
      const name = (await readdir(dir)).find(entry => !oldNames.has(entry));
      if (!name) return false;
      path = join(dir, name);
      return (await stat(path)).size === 120000;
    });
    await rename(path, path + ".moved");
    const replacement = "u".repeat(120000);
    await writeFile(path, replacement, { flag: "wx" });
    if (abort) {
      assert((await host.call("tools.abort", { sessionId: session.id, toolCallId: id })).aborted);
      assertToolFailure(await pending, "TOOL_ABORTED");
    } else {
      await writeFile(join(workspace, id + ".done"), "");
      const { content: swapped } = await pending;
      assert.equal(swapped.exitCode, 0);
      assert(swapped.stdout.includes("Output file unavailable") && !swapped.stdout.includes(path));
    }
    assert.equal(await readFile(path, "utf8"), replacement);
  }
  await endTurn(host, turnId);
  assert((await host.call("session.delete", { id: session.id })).ok);
  await assert.rejects(stat(dir), { code: "ENOENT" });
  console.log("Foreground Bash: live dual spills, byte equality, Grep, Read, abort, timeout, runner failure, replacement and deletion passed");
} finally {
  await host.stop();
  await rm(root, { recursive: true, force: true });
}
