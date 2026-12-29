import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { configureSession, createSession } from "./e2e/session.mjs";

const temp = await mkdtemp(join(tmpdir(), "pi-provenance-"));
const workspace = join(temp, "workspace");
const data = join(temp, "data");
const host = new Host(resolveHostBinary(), data);
try {
  await mkdir(workspace);
  const path = join(workspace, "notes.txt");
  await writeFile(path, "first\nsecond\nthird\n");
  await host.start();
  const session = await createSession(host, workspace, "Displayed lines");
  await configureSession(host, session, "agent", "auto");
  let sequence = 0;
  const execute = (toolName, args) => host.call("tools.execute", {
    sessionId: session.id, toolCallId: `call-${++sequence}`, mode: "agent",
    toolName, args: { path: "notes.txt", ...args },
  });
  const partialEdit = async (text) => {
    const read = await execute("Read", { limit: 1 });
    assert.equal(read.ok, true);
    return execute("Edit", { tag: read.content.tag, ops: `PUT 3.=3:\n+${text}\n` });
  };
  assert.equal((await execute("Read", {})).ok, true);
  await host.call("workspace.clear", {});
  await host.call("workspace.set", { path: workspace });
  assert.equal((await partialEdit("after switch")).ok, true);
  await host.restart();
  assert.equal((await partialEdit("after restart")).ok, true);
  assert.equal(await readFile(path, "utf8"), "first\nsecond\nafter restart\n");
  await writeFile(path, "first\nsecond\nexternal\n");
  const unseen = await partialEdit("must not land");
  assert.equal(unseen.content.code, "EDIT_LINES_UNSEEN");
  assert.equal(await readFile(path, "utf8"), "first\nsecond\nexternal\n");
  const saved = join(data, "hashline-provenance", `${session.id}.json`);
  const { entries } = JSON.parse(await readFile(saved, "utf8"));
  assert.ok(entries.length > 0 && entries.every(entry => !("text" in entry) && !("tag" in entry)));
  assert.equal((await host.call("session.delete", { id: session.id })).ok, true);
  await assert.rejects(readFile(saved), { code: "ENOENT" });
  console.log("Hashline provenance: reset, restart, isolation and deletion passed");
} finally {
  await host.stop();
  await rm(temp, { recursive: true, force: true });
}
