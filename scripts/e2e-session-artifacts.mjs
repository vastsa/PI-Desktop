import assert from "node:assert/strict";
import { readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { resolveHostBinary } from "./e2e/host.mjs";
import { withScenario } from "./e2e/fixture.mjs";
import { beginTurn, configureSession, createSession, endTurn } from "./e2e/session.mjs";

const generator = `
import { existsSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
const output = process.env.PI_OUTPUT_DIR;
const scratch = process.env.PI_SCRATCH_DIR;
if (!output || !scratch || output === scratch) throw new Error("Missing isolated output");
if (process.argv[2] === "delayed" && !existsSync("release")) {
  for await (const event of watch(".", { signal: AbortSignal.timeout(30000) })) {
    if (event.filename === "release" && existsSync("release")) break;
  }
}
writeFileSync(join(scratch, "temporary.txt"), "draft");
writeFileSync(join(output, ".env"), "excluded");
writeFileSync(join(output, randomUUID() + ".bin"), Buffer.from([0, 255, 1]));
writeFileSync(join(output, "report.csv"), process.argv[2]);
console.log(output);
`;

await withScenario("session-artifacts", async ({ host, workspace, dataDir }) => {
  const { effective: shell } = await host.call("commandShells.list");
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
  const first = await create("first");
  const second = await create("second");
  const write = await host.call("tools.execute", {
    sessionId: first.sessionId, turnId: first.turnId, mode: "agent", toolCallId: "generator",
    toolName: "Write", args: { path: "generate.mjs", content: generator },
  });
  assert.equal(write.ok, true);
  assert.ok(write.content.review);
  const generate = async ({ sessionId, turnId, name }) => {
    const command = `${shell.dialect === "powershell" ? "& " : ""}"${process.execPath}" generate.mjs ${name}`;
    const result = await host.call("tools.execute", {
      sessionId, turnId, mode: "agent", toolCallId: "same-call-id", toolName: "Bash", args: { command },
      yieldAfterInitialWait: name === "delayed",
      expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect,
    });
    let content = result.content;
    if (name === "delayed") {
      assert.ok(content.backgroundTaskId);
      await endTurn(host, turnId);
      await endTurn(host, await startRound(sessionId, "after-yield"));
      await writeFile(join(workspace, "release"), "ready");
      const deadline = performance.now() + 15_000;
      do {
        content = await host.call("backgroundJobs.wait", { sessionId, id: result.content.backgroundTaskId, timeoutMs: 1000 });
      } while (content.state === "running" && performance.now() < deadline);
    } else {
      await endTurn(host, turnId);
    }
    assert.equal(content.exitCode, 0, JSON.stringify(content));
    assert.equal(result.content.review, undefined);
    const directory = await realpath(content.stdout.trim());
    assert.equal(directory, join(dataDir, "session-artifacts", sessionId, "outputs", turnId, basename(directory)));
    await rm(directory, { recursive: true });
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
  const list = (sessionId, query = {}) => host.call("sessionArtifacts.list", { sessionId, ...query });
  const preview = (sessionId, versionId) => host.call("sessionArtifacts.preview", { sessionId, versionId });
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
}, resolveHostBinary(), await realpath(tmpdir()));
console.log("Session artifact isolation, generated content, restart, truncation and cleanup passed.");
