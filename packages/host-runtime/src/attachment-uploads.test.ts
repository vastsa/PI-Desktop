import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, symlink, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { AttachmentUploads, readAttachmentBlob, requireHostUpload } from "./attachment-uploads.js";

let dataDir: string;
let now = 0;
beforeEach(async () => { dataDir = await realpath(await mkdtemp(join(tmpdir(), "pi-uploads-"))); now = 0; });
afterEach(() => rm(dataDir, { recursive: true, force: true }));

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const make = (limits = {}) => new AttachmentUploads({ dataDir, limits, now: () => now });
const declare = (bytes: Buffer, name = "photo.txt", sessionId = "s1") =>
  ({ sessionId, name, mimeType: "text/html", sizeBytes: bytes.byteLength, sha256: sha(bytes) });

it("assembles ordered chunks, tolerates a repeat, and lets the bytes decide the type", async () => {
  const uploads = make();
  const { id } = await uploads.create(declare(PNG, "../../evil.html"), "phone");
  expect(await uploads.append(id, 0, PNG.subarray(0, 10), "phone")).toEqual({ receivedBytes: 10 });
  expect(await uploads.append(id, 0, PNG.subarray(0, 10), "phone")).toEqual({ receivedBytes: 10 });
  await expect(uploads.append(id, 20, PNG.subarray(20), "phone")).rejects.toMatchObject({ code: "CONFLICT", details: { receivedBytes: 10 } });
  await expect(uploads.append(id, 0, Buffer.alloc(10), "phone")).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(uploads.complete(id, "phone")).rejects.toMatchObject({ code: "CONFLICT" });
  await uploads.append(id, 10, PNG.subarray(10), "phone");
  expect(await uploads.complete(id, "phone")).toMatchObject({ status: "ready", mimeType: "image/png" });
  const [attachment] = uploads.resolve([id], "s1", "phone");
  expect(attachment).toMatchObject({ kind: "image", name: "../../evil.html" });
  expect(attachment!.path.startsWith(join(dataDir, "scratch", "s1", "uploads"))).toBe(true);
  expect(await readFile(attachment!.path)).toEqual(PNG);
});

it("keeps an upload private to its device and session", async () => {
  const uploads = make();
  const { id } = await uploads.create(declare(PNG), "phone");
  await expect(async () => uploads.append(id, 0, PNG, "laptop")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await uploads.append(id, 0, PNG, "phone");
  expect(() => uploads.resolve([id], "s1", "phone")).toThrow(/not ready/);
  await uploads.complete(id, "phone");
  expect(() => uploads.resolve([id], "s2", "phone")).toThrow(/not ready for this session/);
  expect(() => uploads.resolve([id], "s1", "laptop")).toThrow(/unknown/);
});

it("bounds size and parallel uploads and removes a file whose hash does not match", async () => {
  const uploads = make({ maxBytes: 100, maxPending: 2 });
  await expect(uploads.create(declare(Buffer.alloc(101)), "phone")).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  const created = await Promise.allSettled([1, 2, 3].map(() => uploads.create({ ...declare(PNG), sha256: "0".repeat(64) }, "phone")));
  expect(created.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
  const id = (created[0] as PromiseFulfilledResult<{ id: string }>).value.id;
  await expect(uploads.append(id, 0, Buffer.alloc(PNG.byteLength + 1), "phone")).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  await uploads.append(id, 0, PNG, "phone");
  await expect(uploads.complete(id, "phone")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(await readdir(join(dataDir, "scratch", "s1", "uploads"))).toHaveLength(1);
});

it("expires an unused upload but keeps one a turn was admitted with", async () => {
  const uploads = make({ lifetimeMs: 1_000 });
  const ids = [];
  for (let index = 0; index < 2; index += 1) {
    const { id } = await uploads.create(declare(PNG), "phone");
    await uploads.append(id, 0, PNG, "phone");
    await uploads.complete(id, "phone");
    ids.push(id);
  }
  uploads.retain([ids[1]!]);
  now = 5_000;
  expect(() => uploads.resolve([ids[0]!], "s1", "phone")).toThrow(/expired/);
  expect(uploads.resolve([ids[1]!], "s1", "phone")).toHaveLength(1);
  await uploads.create(declare(PNG), "phone");
  expect(await readdir(join(dataDir, "scratch", "s1", "uploads"))).toHaveLength(2);
});

it("refuses redirected session storage and unsafe session ids", async () => {
  await mkdir(join(dataDir, "elsewhere"));
  await mkdir(join(dataDir, "scratch"));
  await symlink(join(dataDir, "elsewhere"), join(dataDir, "scratch", "s1"), "junction");
  await expect(make().create(declare(PNG), "phone")).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(make().create(declare(PNG, "a", "../s1"), "phone")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("reads a stored blob in parts and never a path", async () => {
  const ref = `attachments/${sha(PNG)}`;
  await mkdir(join(dataDir, "attachments"));
  await writeFile(join(dataDir, ref), PNG);
  const first = await readAttachmentBlob(dataDir, ref, 0, 10);
  const rest = await readAttachmentBlob(dataDir, ref, 10, 10_000);
  expect([first.eof, rest.eof, first.sizeBytes]).toEqual([false, true, PNG.byteLength]);
  expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(rest.data, "base64")])).toEqual(PNG);
  await expect(readAttachmentBlob(dataDir, "attachments/../secret", 0, 1)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await expect(readAttachmentBlob(dataDir, `attachments/${"0".repeat(64)}`, 0, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("reads a session scratch image in parts and rejects traversal", async () => {
  await mkdir(join(dataDir, "scratch", "s1"), { recursive: true });
  await mkdir(join(dataDir, "scratch", "s2"), { recursive: true });
  await writeFile(join(dataDir, "scratch", "s1", "generated-1.png"), PNG);
  await writeFile(join(dataDir, "scratch", "s2", "secret.png"), PNG);
  const first = await readAttachmentBlob(dataDir, "scratch/s1/generated-1.png", 0, 12);
  const rest = await readAttachmentBlob(dataDir, "scratch/s1/generated-1.png", 12, 10_000);
  expect([first.eof, rest.eof, first.sizeBytes]).toEqual([false, true, PNG.byteLength]);
  expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(rest.data, "base64")])).toEqual(PNG);
  await expect(readAttachmentBlob(dataDir, "scratch/s1/../s2/secret.png", 0, 10)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await expect(readAttachmentBlob(dataDir, "scratch/s1/missing.png", 0, 10)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("hands a file for the Host over once, under its own name, and leaves nothing behind", async () => {
  const root = join(dataDir, "uploads");
  await mkdir(join(root, "att_old"), { recursive: true });
  const uploads = make();
  const { sessionId: _, ...file } = declare(PNG, "../My skill.md");
  const add = async () => {
    const created = await uploads.create(file, "phone");
    expect(created).not.toHaveProperty("sessionId");
    await uploads.append(created.id, 0, PNG, "phone");
    await uploads.complete(created.id, "phone");
    return created.id;
  };
  const id = await add();
  expect(await readdir(root)).toEqual([id]);
  expect(() => uploads.resolve([id], "s1", "phone")).toThrow(/not ready for this session/);
  await expect(uploads.consume(id, "laptop", async () => 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const path = await uploads.consume(id, "phone", async (given) => {
    expect(await readFile(await requireHostUpload(dataDir, given))).toEqual(PNG);
    return given;
  });
  expect(path).toBe(join(root, id, "My_skill.md"));
  await expect(uploads.consume(id, "phone", async () => 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(uploads.consume(await add(), "phone", async () => { throw new Error("bad file"); })).rejects.toThrow("bad file");
  expect(await readdir(root)).toEqual([]);

  const turnFile = await uploads.create(declare(PNG), "phone");
  await uploads.append(turnFile.id, 0, PNG, "phone");
  await uploads.complete(turnFile.id, "phone");
  await expect(uploads.consume(turnFile.id, "phone", async () => 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("accepts no other path as an upload", async () => {
  const outside = join(dataDir, "secret.md");
  await writeFile(outside, "secret");
  await expect(requireHostUpload(dataDir, outside)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await mkdir(join(dataDir, "uploads"));
  await symlink(outside, join(dataDir, "uploads", "link.md"), "file");
  for (const path of [outside, join(dataDir, "uploads", "link.md"), join(dataDir, "uploads", "..", "secret.md"), join(dataDir, "uploads")]) {
    await expect(requireHostUpload(dataDir, path)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
});
