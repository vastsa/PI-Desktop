import assert from "node:assert/strict";
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  handleCodexImportArguments,
  hasCodexImportArgument,
} from "../main/importers/codex-import-command.ts";

const requestId = "10be4605-c867-497b-888d-04063cdb239b";
const args = ["PI-Desktop.exe", `--pi-codex-import=${requestId}`];

async function fixture(t) {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-codex-command-test-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const directory = join(tempDir, `pi-desktop-codex-import-${requestId}`);
  return {
    tempDir,
    directory,
    requestPath: join(directory, "request.json"),
    resultPath: join(directory, "result.json"),
    readResult: async () => JSON.parse(await readFile(join(directory, "result.json"), "utf8")),
  };
}

test("the Codex command flag is distinct from an ordinary app launch", async (t) => {
  const { tempDir } = await fixture(t);
  const unexpected = () => assert.fail("ordinary launches and malformed flags must not run imports");
  assert.equal(hasCodexImportArgument(["PI-Desktop.exe", "--pi-codex-importer"]), false);
  assert.equal(await handleCodexImportArguments(["PI-Desktop.exe"], tempDir, unexpected), false);
  for (const command of [
    ["--pi-codex-import"],
    ["--pi-codex-import=../outside"],
    [`${args[1]}\n`],
    [args[1], args[1]],
  ]) {
    assert.equal(hasCodexImportArgument(command), true);
    assert.equal(await handleCodexImportArguments(command, tempDir, unexpected), true);
  }
});

test("a valid request is executed once and publishes the completed result", async (t) => {
  const { tempDir, directory, requestPath, resultPath, readResult } = await fixture(t);
  await mkdir(directory);
  const request = {
    operation: "import",
    chatIds: ["019ba771-bc12-719a-820d-4c8ddbaa015f"],
    projectPath: "X:\\Documents\\Example project",
    targetProjectPath: "C:\\Projects\\Example project",
    includeArchived: true,
  };
  await writeFile(requestPath, JSON.stringify(request));
  const outcome = {
    imported: 0,
    skipped: 0,
    failed: 1,
    entries: [{ externalId: request.chatIds[0], status: "failed", code: "unsupported_entry" }],
  };
  const { promise: entered, resolve: enter } = Promise.withResolvers();
  const { promise: released, resolve: release } = Promise.withResolvers();
  const execution = handleCodexImportArguments(args, tempDir, async (input) => {
    enter(input);
    await released;
    return outcome;
  });
  assert.deepEqual(
    await Promise.race([
      entered,
      execution.then(() => assert.fail("valid request was not passed to the importer")),
    ]),
    request,
  );
  try {
    await assert.rejects(access(resultPath), { code: "ENOENT" });
    assert.equal(
      await handleCodexImportArguments(args, tempDir, () => assert.fail("duplicate import")),
      true,
    );
  } finally {
    release();
  }
  assert.equal(await execution, true);
  assert.deepEqual(await readResult(), { ok: true, result: outcome });
});

test("unsafe and malformed request data fails without calling the importer", async (t) => {
  for (const [label, input] of [
    ["malformed JSON", "not-json"],
    ["unknown operation", { operation: "run" }],
    ["import without a selection", { operation: "import" }],
    ["conflicting selectors", { operation: "import", all: true, chatIds: ["abc"] }],
    ["unscoped override", { operation: "import", all: true, targetProjectPath: "C:\\Override" }],
    ["path in a chat ID", { operation: "import", chatIds: ["../arbitrary.jsonl"] }],
    ["line break in a chat ID", { operation: "import", chatIds: ["abc\n"] }],
    ["invalid archive flag", { operation: "list", includeArchived: 1 }],
    ["relative project path", { operation: "list", projectPath: "relative/path" }],
    ["override in a list request", { operation: "list", targetProjectPath: "/override" }],
    ["custom result path", { operation: "list", resultPath: "../outside.json" }],
    ["oversized request", " ".repeat(128 * 1024 + 1)],
  ]) {
    await t.test(label, async (t) => {
      const { tempDir, directory, requestPath, readResult } = await fixture(t);
      await mkdir(directory);
      await writeFile(requestPath, typeof input === "string" ? input : JSON.stringify(input));
      assert.equal(
        await handleCodexImportArguments(args, tempDir, () => assert.fail("invalid request")),
        true,
      );
      assert.deepEqual(await readResult(), { ok: false, error: "Invalid Codex import request." });
    });
  }
});

test("a linked request directory is ignored", async (t) => {
  const { tempDir, directory, resultPath } = await fixture(t);
  const outside = join(tempDir, "unrelated");
  await mkdir(outside);
  await writeFile(join(outside, "request.json"), '{"operation":"list"}');
  await symlink(outside, directory, "junction");

  assert.equal(
    await handleCodexImportArguments(args, tempDir, () => assert.fail("linked request directory")),
    true,
  );
  await assert.rejects(access(resultPath), { code: "ENOENT" });
});

test("a request file linked to an unrelated file is rejected", async (t) => {
  const { tempDir, directory, requestPath, readResult } = await fixture(t);
  const outside = join(tempDir, "unrelated.json");
  await mkdir(directory);
  await writeFile(outside, '{"operation":"list"}');
  await link(outside, requestPath);

  assert.equal(
    await handleCodexImportArguments(args, tempDir, () => assert.fail("linked request file")),
    true,
  );
  assert.deepEqual(await readResult(), { ok: false, error: "Invalid Codex import request." });
});

test("an internal exception writes a safe error instead of reflecting exception data", async (t) => {
  const { tempDir, directory, requestPath, readResult } = await fixture(t);
  await mkdir(directory);
  await writeFile(requestPath, '{"operation":"list"}');
  assert.equal(
    await handleCodexImportArguments(args, tempDir, async () => {
      throw new Error("synthetic private data");
    }),
    true,
  );
  assert.deepEqual(await readResult(), { ok: false, error: "Codex import could not complete." });
});
