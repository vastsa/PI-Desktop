import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { composerDraftFiles } = await import("../electron/main/composer-draft-files.ts");

async function tempProject(context) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-draft-files-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("picker and paste retain bytes in the owner until the first send", async context => {
  const root = await tempProject(context);
  const sender = new EventEmitter();
  const drafts = composerDraftFiles(sender);
  const original = join(root, "note.txt");
  await writeFile(original, "original");
  const [note] = await drafts.pick([original], [], false, null);
  await rm(original);
  const [image] = drafts.paste([{ name: "shot.png", mimeType: "image/png", data: Uint8Array.of(1, 2, 3).buffer }], [note.path]);
  assert.equal(drafts.preview(note.path, false).content, "original");
  assert.equal(drafts.preview(image.path, true).dataUrl, "data:image/png;base64,AQID");
  assert.deepEqual(await readdir(root), []);
  const keys = [image.path, note.path];
  await assert.rejects(composerDraftFiles(new EventEmitter()).adopt(root, "other", root, keys), /unavailable/);
  await assert.rejects(drafts.adopt(root, "../invalid", root, keys), /invalid session id/);
  const sending = drafts.adopt(root, "first", root, keys);
  await assert.rejects(drafts.adopt(root, "second", root, keys), /unavailable/);
  const [savedImage, savedNote] = await sending;
  assert.ok(savedImage.path.startsWith(join(root, "scratch", "first", "pasted")));
  assert.deepEqual([...await readFile(savedImage.path)], [1, 2, 3]);
  assert.equal(await readFile(savedNote.path, "utf8"), "original");
  await assert.rejects(drafts.adopt(root, "second", root, keys), /unavailable/);
});

test("native non-image references require the original local project and are never previewed as bytes", async context => {
  const root = await tempProject(context);
  const other = await tempProject(context);
  const original = join(root, "note.txt");
  await writeFile(original, "local");
  const drafts = composerDraftFiles(new EventEmitter());
  const [note] = await drafts.pick([original], [], true, root);
  assert.throws(() => drafts.preview(note.path, false), /unavailable/);
  for (const project of [undefined, other]) {
    await assert.rejects(drafts.adopt(root, "first", project, [note.path]), /does not belong/);
  }
  assert.deepEqual(await readdir(root), ["note.txt"]);
  const [saved] = await drafts.adopt(root, "first", root, [note.path]);
  assert.equal(saved.path, original);
  assert.ok(saved.localReference);
});

test("a partial import failure removes only new metadata and leaves both keys retryable", async context => {
  const root = await tempProject(context);
  const original = join(root, "original.txt");
  await writeFile(original, "keep");
  const drafts = composerDraftFiles(new EventEmitter());
  const [reference] = await drafts.pick([original], [], true, root);
  const [copy] = await drafts.pick([original], [reference.path], false, root);
  const keys = [reference.path, copy.path];
  await writeFile(join(root, "scratch"), "unavailable");
  await assert.rejects(drafts.adopt(root, "first", root, keys), /ENOTDIR|EEXIST/);
  assert.deepEqual(await readdir(join(root, "composer-file-references")), []);
  assert.equal(await readFile(original, "utf8"), "keep");
  await rm(join(root, "scratch"));
  assert.equal((await drafts.adopt(root, "first", root, keys)).length, 2);
});

test("removed draft keys and keys from a previous document expire", () => {
  const sender = new EventEmitter();
  const drafts = composerDraftFiles(sender);
  const files = [{ name: "note.txt", mimeType: "text/plain", data: Uint8Array.of(65).buffer }];
  const [first] = drafts.paste(files, []);
  const [second] = drafts.paste(files, []);
  assert.throws(() => drafts.preview(first.path, false), /unavailable/);
  sender.emit("did-navigate");
  assert.throws(() => composerDraftFiles(sender).preview(second.path, false), /unavailable/);
});
