import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { resolveHostBinary } from "./e2e/host.mjs";
import { withScenario } from "./e2e/fixture.mjs";
import { beginTurn, configureSession, createSession, endTurn } from "./e2e/session.mjs";

const generator = `
import { existsSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
const output = process.env.PI_OUTPUT_DIR;
const scratch = process.env.PI_SCRATCH_DIR;
if (!output || !scratch || output === scratch) throw new Error("Missing isolated output");
const mode = process.argv[2];
if (mode === "delayed" && !existsSync("release")) {
  for await (const event of watch(".", { signal: AbortSignal.timeout(30000) })) {
    if (event.filename === "release" && existsSync("release")) break;
  }
}
const draftDir = join(scratch, "draft-dir");
mkdirSync(draftDir, { recursive: true });
writeFileSync(join(scratch, "temporary.txt"), "draft");
writeFileSync(join(draftDir, "target.txt"), "target");
writeFileSync(join(output, ".env"), "excluded");
linkSync(join(scratch, "temporary.txt"), join(output, "hardlink.txt"));
symlinkSync(draftDir, join(output, "linked-draft"), process.platform === "win32" ? "junction" : "dir");
writeFileSync(join(output, randomUUID() + ".bin"), Buffer.from([0, 255, 1]));
writeFileSync(join(output, "report.csv"), mode);
if (mode === "large") {
  writeFileSync(join(output, "large.bin"), Buffer.alloc(16 * 1024 * 1024 + 1, 0x25));
}
console.log(output);
`;

const backgroundWorker = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { join } from "node:path";
const output = process.env.PI_OUTPUT_DIR;
if (!output) throw new Error("Missing isolated output");
const [readyName, releaseName] = process.argv.slice(2);
writeFileSync(join(output, "partial.txt"), "started");
writeFileSync(readyName, "ready");
if (!existsSync(releaseName)) {
  for await (const event of watch(".", { signal: AbortSignal.timeout(30000) })) {
    if (event.filename === releaseName && existsSync(releaseName)) break;
  }
}
appendFileSync(join(output, "partial.txt"), "finished");
console.log(output);
`;

const writer = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.env.PI_OUTPUT_DIR, process.argv[2]), process.argv[3]);
console.log(process.env.PI_OUTPUT_DIR);
`;

const pathExists = (path) => lstat(path).then(() => true, () => false);
const waitForFile = async (path) => {
  const deadline = performance.now() + 15_000;
  while (!existsSync(path)) {
    if (performance.now() >= deadline) throw new Error("Timed out waiting for " + path);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

await withScenario("session-artifacts", async ({ host, workspace, dataDir }) => {
  const { effective: shell } = await host.call("commandShells.list");
  const runner = (script, args = "") =>
    `${shell.dialect === "powershell" ? "& " : ""}"${process.execPath}" ${script}${args ? " " + args : ""}`;
  const startRound = async (sessionId, id) => {
    const turnId = await beginTurn(host, sessionId);
    await host.call("session.appendMessage", {
      sessionId, turnId, message: { id, role: "user", content: "Create a report", createdAt: new Date().toISOString() },
    });
    return turnId;
  };
  const create = async (name) => {
    const session = await createSession(host, workspace, name);
    await configureSession(host, session, "agent", "auto");
    return { sessionId: session.id, turnId: await startRound(session.id, name), name };
  };
  const list = (sessionId, query = {}) => host.call("sessionArtifacts.list", { sessionId, ...query });
  const preview = (sessionId, versionId) => host.call("sessionArtifacts.preview", { sessionId, versionId });
  const assertCleaned = async (directory, sessionId) => {
    for (const entry of [".env", "hardlink.txt", "linked-draft"]) {
      assert.equal(await pathExists(join(directory, entry)), false, entry + " must be removed");
    }
    const scratchDir = join(dataDir, "scratch", sessionId);
    assert.equal(await readFile(join(scratchDir, "temporary.txt"), "utf8"), "draft");
    assert.equal(await readFile(join(scratchDir, "draft-dir", "target.txt"), "utf8"), "target");
  };
  const waitBackground = async (sessionId, id) => {
    const deadline = performance.now() + 15_000;
    let content;
    do {
      content = await host.call("backgroundJobs.wait", { sessionId, id, timeoutMs: 1000 });
    } while (content.state === "running" && performance.now() < deadline);
    return content;
  };
  const first = await create("first");
  const second = await create("second");
  const write = await host.call("tools.execute", {
    sessionId: first.sessionId, turnId: first.turnId, mode: "agent", toolCallId: "generator",
    toolName: "Write", args: { path: "generate.mjs", content: generator },
  });
  assert.equal(write.ok, true);
  assert.ok(write.content.review);
  const generate = async ({ sessionId, turnId, name, keepOutput = false, script = "generate.mjs" }) => {
    const result = await host.call("tools.execute", {
      sessionId, turnId, mode: "agent", toolCallId: "same-call-id", toolName: "Bash",
      args: { command: runner(script, name) },
      yieldAfterInitialWait: name === "delayed",
      expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect,
    });
    let content = result.content;
    if (name === "delayed") {
      assert.ok(content.backgroundTaskId);
      await endTurn(host, turnId);
      await endTurn(host, await startRound(sessionId, "after-yield"));
      await writeFile(join(workspace, "release"), "ready");
      content = await waitBackground(sessionId, result.content.backgroundTaskId);
    } else {
      await endTurn(host, turnId);
    }
    assert.equal(content.exitCode, 0, JSON.stringify(content));
    assert.equal(result.content.review, undefined);
    const directory = await realpath(content.stdout.trim());
    assert.equal(directory, join(dataDir, "session-artifacts", sessionId, "outputs", turnId, basename(directory)));
    await assertCleaned(directory, sessionId);
    if (!keepOutput) await rm(directory, { recursive: true });
    return { content, directory };
  };
  const delayed = await create("delayed");
  await Promise.all([generate(first), generate(second), generate(delayed)]);
  const internal = await beginTurn(host, first.sessionId);
  const internalWrite = await host.call("tools.execute", {
    sessionId: first.sessionId, turnId: internal, mode: "agent", toolCallId: "internal-write",
    toolName: "Write", args: { path: "internal.txt", content: "internal" },
  });
  assert.equal(internalWrite.ok, true);
  assert.ok(internalWrite.content.review);
  const presentation = await host.call("tools.execute", {
    sessionId: first.sessionId, turnId: internal, mode: "agent", toolCallId: "internal-presentation",
    toolName: "Read", args: { path: "internal.txt", present: true },
  });
  assert.equal(presentation.ok, false);
  assert.equal(presentation.content.code, "ARTIFACT_UNAVAILABLE");
  await endTurn(host, internal);
  await writeFile(join(workspace, "generate.mjs"), "unrelated user edit");
  await endTurn(host, await startRound(first.sessionId, "empty"));
  await host.restart();
  assert.deepEqual((await list(first.sessionId, { recentTurns: 1 })).items, []);
  assert.deepEqual((await list(delayed.sessionId, { recentTurns: 1 })).items, []);
  for (const session of [first, second, delayed]) {
    const { items } = await list(session.sessionId);
    assert.equal(items.length, session === first ? 3 : 2);
    for (const item of items) {
      assert.equal(item.turnId, session.name);
      const { base64 } = await preview(session.sessionId, item.versionId);
      const expected = item.source === "native" ? Buffer.from(generator)
        : item.path === "report.csv" ? Buffer.from(session.name) : Buffer.from([0, 255, 1]);
      assert.deepEqual(Buffer.from(base64, "base64"), expected);
      const other = session === first ? second : first;
      assert.equal((await preview(other.sessionId, item.versionId)).unavailable, "notFound");
    }
  }
  const page = await list(first.sessionId, { limit: 1 });
  const rest = await list(first.sessionId, { beforeRevision: page.nextBeforeRevision });
  assert.equal(rest.items.length, 2);
  assert.ok(rest.items.every((item) => item.revision < page.items[0].revision));
  await host.call("session.truncateFrom", { sessionId: first.sessionId, fromMessageId: "first" });
  assert.deepEqual((await list(first.sessionId)).items, []);
  assert.equal((await preview(first.sessionId, page.items[0].versionId)).unavailable, "notFound");
  const firstRoot = join(dataDir, "session-artifacts", first.sessionId);
  assert.deepEqual(await readdir(join(firstRoot, "objects")), []);
  assert.deepEqual(await readdir(join(firstRoot, "outputs")), []);
  const secondRoot = join(dataDir, "session-artifacts", second.sessionId);
  assert.equal((await readdir(join(secondRoot, "objects"))).length, 2);
  assert.ok((await readdir(join(secondRoot, "outputs"))).length > 0);
  assert.equal((await list(second.sessionId)).items.length, 2);

  const large = await create("large");
  await writeFile(join(workspace, "generate-large.mjs"), generator);
  const largeRun = await generate({ ...large, keepOutput: true, script: "generate-large.mjs" });
  const largeItems = (await list(large.sessionId)).items;
  assert.equal(largeItems.length, 3);
  const big = largeItems.find((item) => item.path === "large.bin");
  assert.ok(big);
  assert.equal(big.size, 16 * 1024 * 1024 + 1);
  assert.equal(big.unavailable, "tooLarge");
  assert.equal((await preview(large.sessionId, big.versionId)).unavailable, "tooLarge");
  const bigPath = join(largeRun.directory, "large.bin");
  const located = await host.call("sessionArtifacts.target", { sessionId: large.sessionId, versionId: big.versionId });
  assert.equal(await realpath(located.path), bigPath);
  await rm(bigPath);
  const missing = await host.call("sessionArtifacts.target", { sessionId: large.sessionId, versionId: big.versionId });
  assert.equal(missing.unavailable, "notFound");

  await writeFile(join(workspace, "write-output.mjs"), writer);
  const failedCapture = await create("failed-capture");
  const failedRoot = join(dataDir, "session-artifacts", failedCapture.sessionId);
  await mkdir(failedRoot, { recursive: true });
  await writeFile(join(failedRoot, "objects"), "blocked");
  const failedRun = await host.call("tools.execute", {
    sessionId: failedCapture.sessionId, turnId: failedCapture.turnId, mode: "agent",
    toolCallId: "failed-capture-1", toolName: "Bash",
    args: { command: runner("write-output.mjs", "original.txt original") },
    expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect,
  });
  assert.equal(failedRun.ok, true, JSON.stringify(failedRun));
  assert.equal(failedRun.content.exitCode, 0);
  assert.equal(failedRun.content.artifactError.code, "ARTIFACT_UNAVAILABLE");
  await endTurn(host, failedCapture.turnId);
  const failedOutput = await realpath(failedRun.content.stdout.trim());
  assert.equal(await readFile(join(failedOutput, "original.txt"), "utf8"), "original");
  assert.deepEqual((await list(failedCapture.sessionId)).items, []);
  await rm(join(failedRoot, "objects"));
  await mkdir(join(failedRoot, "objects"));
  const recoveredTurn = await startRound(failedCapture.sessionId, "failed-capture-recovery");
  const recoveredRun = await host.call("tools.execute", {
    sessionId: failedCapture.sessionId, turnId: recoveredTurn, mode: "agent",
    toolCallId: "failed-capture-2", toolName: "Bash",
    args: { command: runner("write-output.mjs", "later.txt later") },
    expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect,
  });
  assert.equal(recoveredRun.ok, true, JSON.stringify(recoveredRun));
  assert.equal(recoveredRun.content.exitCode, 0);
  await endTurn(host, recoveredTurn);
  const failedItems = (await list(failedCapture.sessionId)).items;
  assert.equal(failedItems.length, 1);
  assert.equal(failedItems[0].path, "later.txt");
  assert.equal(await readFile(join(failedOutput, "original.txt"), "utf8"), "original");

  await writeFile(join(workspace, "background-worker.mjs"), backgroundWorker);
  const background = await create("background");
  const live = await host.call("tools.execute", {
    sessionId: background.sessionId, turnId: background.turnId, mode: "agent", toolCallId: "bg-live",
    toolName: "Bash", args: { command: runner("background-worker.mjs", "bg-ready bg-release") },
    runInBackground: true, expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect,
  });
  assert.equal(live.ok, true, JSON.stringify(live));
  const liveJob = live.content.backgroundTaskId;
  assert.ok(liveJob);
  await waitForFile(join(workspace, "bg-ready"));
  const bgTurnDir = join(dataDir, "session-artifacts", background.sessionId, "outputs", background.turnId);
  const [bgExecution] = await readdir(bgTurnDir);
  const bgOutput = join(bgTurnDir, bgExecution);
  assert.equal(await readFile(join(bgOutput, "partial.txt"), "utf8"), "started");
  await endTurn(host, background.turnId);
  await endTurn(host, await startRound(background.sessionId, "later"));
  const deletedLater = await host.call("session.deleteMessage", { sessionId: background.sessionId, messageId: "later" });
  assert.equal(deletedLater.deleted, true);
  assert.equal(await readFile(join(bgOutput, "partial.txt"), "utf8"), "started");
  await writeFile(join(workspace, "bg-release"), "go");
  const liveDone = await waitBackground(background.sessionId, liveJob);
  assert.equal(liveDone.state, "exited", JSON.stringify(liveDone));
  assert.equal(liveDone.exitCode, 0);
  assert.equal(await readFile(join(bgOutput, "partial.txt"), "utf8"), "startedfinished");
  const bgItems = (await list(background.sessionId)).items;
  assert.equal(bgItems.length, 1);
  assert.equal(bgItems[0].path, "partial.txt");
  assert.equal(bgItems[0].turnId, "background");
  const bgLocated = await host.call("sessionArtifacts.target", { sessionId: background.sessionId, versionId: bgItems[0].versionId });
  assert.equal(await readFile(bgLocated.path, "utf8"), "startedfinished");

  const hiding = await create("hiding");
  const hidden = await host.call("tools.execute", {
    sessionId: hiding.sessionId, turnId: hiding.turnId, mode: "agent", toolCallId: "hide-live",
    toolName: "Bash", args: { command: runner("background-worker.mjs", "hide-ready hide-release") },
    runInBackground: true, expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect,
  });
  assert.equal(hidden.ok, true, JSON.stringify(hidden));
  const hiddenJob = hidden.content.backgroundTaskId;
  assert.ok(hiddenJob);
  await waitForFile(join(workspace, "hide-ready"));
  const hideTurnDir = join(dataDir, "session-artifacts", hiding.sessionId, "outputs", hiding.turnId);
  const [hideExecution] = await readdir(hideTurnDir);
  const hideOutput = join(hideTurnDir, hideExecution);
  await endTurn(host, hiding.turnId);
  const deletedOrigin = await host.call("session.deleteMessage", { sessionId: hiding.sessionId, messageId: "hiding" });
  assert.equal(deletedOrigin.deleted, true);
  assert.equal(await pathExists(join(hideOutput, "partial.txt")), true);
  await writeFile(join(workspace, "hide-release"), "go");
  const hiddenDone = await waitBackground(hiding.sessionId, hiddenJob);
  assert.equal(hiddenDone.state, "exited", JSON.stringify(hiddenDone));
  assert.equal(hiddenDone.exitCode, 0);
  assert.equal(await pathExists(hideOutput), false);
  assert.equal(await pathExists(hideTurnDir), false);
  assert.deepEqual((await list(hiding.sessionId)).items, []);

  const cancelling = await create("cancelling");
  const canceled = await host.call("tools.execute", {
    sessionId: cancelling.sessionId, turnId: cancelling.turnId, mode: "agent", toolCallId: "cancel-live",
    toolName: "Bash", args: { command: runner("background-worker.mjs", "cancel-ready cancel-release") },
    runInBackground: true, expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect,
  });
  assert.equal(canceled.ok, true, JSON.stringify(canceled));
  const cancelJob = canceled.content.backgroundTaskId;
  assert.ok(cancelJob);
  await waitForFile(join(workspace, "cancel-ready"));
  const cancelTurnDir = join(dataDir, "session-artifacts", cancelling.sessionId, "outputs", cancelling.turnId);
  const [cancelExecution] = await readdir(cancelTurnDir);
  const cancelOutput = join(cancelTurnDir, cancelExecution);
  await endTurn(host, cancelling.turnId);
  const deletedCancelOrigin = await host.call("session.deleteMessage", { sessionId: cancelling.sessionId, messageId: "cancelling" });
  assert.equal(deletedCancelOrigin.deleted, true);
  assert.equal(await pathExists(join(cancelOutput, "partial.txt")), true);
  const stopped = await host.call("backgroundJobs.stop", { sessionId: cancelling.sessionId, id: cancelJob, timeoutMs: 1000 });
  assert.equal(stopped.state, "stopped", JSON.stringify(stopped));
  assert.equal(await pathExists(cancelOutput), false);
  assert.equal(await pathExists(cancelTurnDir), false);
  assert.deepEqual((await list(cancelling.sessionId)).items, []);
}, resolveHostBinary(), await realpath(tmpdir()));
console.log("Session artifact isolation, generated content, large-file location, links, background lifecycle, restart, truncation and cleanup passed.");
