/** Offline Host -> Main -> runtime quotation, without a live model or profile. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { sessionReferenceBlock } from "../packages/agent-runtime/dist/runtime.js";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { markComposerReferences, resolveSessionReferences } = await import(
  "../apps/desktop/electron/main/session-references.ts"
);
const binary = resolveHostBinary();
const root = mkdtempSync(join(tmpdir(), "pi-explicit-reference-"));
const host = new Host(binary, join(root, "data"), {
  env: { PI_DESKTOP_AGENTS_DIR: join(root, "agents") },
});
async function create(title) {
  const projectPath = join(root, title);
  mkdirSync(projectPath);
  return (await host.call("session.create", { title, mode: "agent", projectPath })).session;
}
try {
  await host.start();
  const source = await create("Source");
  const target = await create("Target");
  const marker = randomUUID();
  const { turnId } = await host.call("session.beginTurn", { sessionId: source.id });
  await host.call("session.appendMessage", {
    sessionId: source.id, turnId,
    message: { id: randomUUID(), role: "user", content: marker, createdAt: new Date().toISOString(), status: "complete" },
  });
  await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
  const resolve = request => resolveSessionReferences({
    host, logger: { app() {} }, projectPath: target.projectPath, ...request,
  });
  const link = "pi-desktop://session/" + source.id;
  for (const content of ["Read " + link, source.id, source.id.toUpperCase(), "~~~log\nerror\n~~~\nRead " + link]) {
    const request = { sessionId: target.id, content, composerInputTargets: [source.id] };
    assert.deepEqual(await resolve(request), []);
    markComposerReferences(request);
    const attachments = await resolve(request);
    assert.equal(attachments.length, 1);
    const [attachment] = attachments;
    assert.equal(attachment.ref, source.id);
    const block = sessionReferenceBlock({ ...attachment, path: attachment.ref });
    assert.ok(block.includes(marker));
    assert.deepEqual(await resolve(JSON.parse(JSON.stringify(request))), []);
  }
  console.log("PASS E2E-SESSION-reference-conversation-link (local groups, explicit targets, replay)");
} finally {
  await host.stop();
  rmSync(root, { recursive: true, force: true });
}
