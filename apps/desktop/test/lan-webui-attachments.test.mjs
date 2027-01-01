import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import test from "node:test";
import { send, webui } from "./helpers/lan-webui-fixture.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/iVQAAAAASUVORK5CYII=", "base64");

async function setup(t) {
  const fixture = await webui(t);
  const phone = await (await fixture.pair()).connect();
  return { ...fixture, phone };
}

/** Upload one file as the page does. */
async function upload(client, sessionId, [name, content, mimeType]) {
  const bytes = Buffer.from(content);
  const { attachment } = await client.call("attachment/create", {
    sessionId, name, mimeType, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  await client.call("attachment/append", { attachmentId: attachment.id, offset: 0, data: bytes.toString("base64") });
  await client.call("attachment/complete", { attachmentId: attachment.id });
  return attachment.id;
}

test("a paired browser sends local file bytes through the desktop attachment pipeline", async (t) => {
  const { phone, turns, dataDir, recorded } = await setup(t);
  assert.equal((await phone.call("session/conversation", { sessionId: "s-a1" })).attachmentLimits.count, 5);
  const key = randomUUID();
  const attachments = [
    await upload(phone, "s-a1", ["notes.txt", "local fixture", "text/plain"]),
    await upload(phone, "s-a1", ["pixel.png", png, "application/octet-stream"]),
  ];
  const message = { key, attachments, messageId: key };
  const turnId = await send(phone, "s-a1", "", message);
  assert.equal(await send(phone, "s-a1", "", message), turnId, "a retry does not repeat the turn");
  await assert.rejects(send(phone, "s-a1", "different input", message), { code: "IDEMPOTENCY_CONFLICT" });
  const { input } = turns[0].params;
  assert.equal(input.text, "");
  assert.equal(input.userMessageId, key);
  assert.deepEqual(input.attachments.map(({ name, kind, mimeType }) => [name, kind, mimeType]), [
    ["notes.txt", "file", "text/plain"], ["pixel.png", "image", "image/png"],
  ]);
  const scratch = join(dataDir, "scratch", "s-a1") + sep;
  assert.ok(input.attachments.every(({ path }) => path.startsWith(scratch)));
  assert.equal(await readFile(input.attachments[0].path, "utf8"), "local fixture");
  assert.deepEqual(await readFile(input.attachments[1].path), png);

  // The real Desktop attachment preparer, with vision chosen as the fixture's model capability.
  const prepare = (await import("../electron/main/prompt-attachments.ts")).preparePromptAttachments;
  const native = await prepare(dataDir, "s-a1", undefined, input.attachments, true, "");
  assert.equal(native[0].fallbackPath, input.attachments[0].path);
  assert.equal(native[1].inlineData, png.toString("base64"));
  recorded.set("s-a1", [{ id: key, role: "user", content: "", attachments: native.map((entry) => entry.message) }]);
  const { messages: history } = await phone.call("session/conversation", { sessionId: "s-a1" });
  const userAttachments = history.items.at(-1).attachments;
  assert.deepEqual(userAttachments.map(({ name, kind }) => [name, kind]), [["notes.txt", "file"], ["pixel.png", "image"]]);
  assert.equal(userAttachments[0].ref, undefined, "non-image files expose no blob ref");
  assert.match(userAttachments[1].ref ?? "", /^attachments\/[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(history), /scratch\/|base64|local fixture/);
  assert.equal(JSON.stringify(history).includes(dataDir), false, "native dataDir must never leak");
  const blob = await phone.call("blob/read", { ref: userAttachments[1].ref, offset: 0, length: 4096 });
  assert.deepEqual(Buffer.from(blob.data, "base64"), png);

  // Generated images in scratch/<sessionId> are exposed as safe logical refs and stream via blob/read.
  const genDir = join(dataDir, "scratch", "s-a1");
  await mkdir(genDir, { recursive: true });
  const genPath = join(genDir, "generated-1.png");
  await writeFile(genPath, png);
  recorded.set("s-a1", [
    ...(recorded.get("s-a1") ?? []),
    {
      id: "gen-tool-1",
      role: "tool",
      toolName: "GenerateImages",
      toolResult: { details: { kind: "generated-images", results: [{ status: "succeeded", index: 0, path: genPath, mimeType: "image/png" }] } },
    },
  ]);
  const { messages: withGen } = await phone.call("session/conversation", { sessionId: "s-a1" });
  const genMsg = withGen.items.find((m) => m.id === "gen-tool-1");
  assert.deepEqual(genMsg.attachments, [{ kind: "image", name: "#1", ref: "scratch/s-a1/generated-1.png", mimeType: "image/png" }]);
  assert.equal(JSON.stringify(withGen).includes(dataDir), false, "native dataDir must never leak for generated images");
  const genBlob = await phone.call("blob/read", { ref: genMsg.attachments[0].ref, offset: 0, length: 4096 });
  assert.deepEqual(Buffer.from(genBlob.data, "base64"), png);

  const fake = await upload(phone, "s-a1", ["fake.png", "not an image", "image/png"]);
  await send(phone, "s-a1", "next", { queue: true, attachments: [fake] });
  const { queue } = await phone.call("session/conversation", { sessionId: "s-a1" });
  assert.deepEqual(queue[0].attachments.map(({ name, kind }) => [name, kind]), [["fake.png", "file"]], "client MIME cannot cause image inlining");
});

test("refused uploads and sends write nothing outside their session and start nothing", async (t) => {
  const { phone, pair, dataDir, meta, turns } = await setup(t);
  const notes = ["notes.txt", "data", "text/plain"];
  await assert.rejects(upload(phone, "unknown", notes), { code: "NOT_FOUND" });
  await assert.rejects(phone.call("attachment/create", {
    sessionId: "s-a1", name: "big.bin", mimeType: "application/octet-stream", sizeBytes: 1024 ** 3, sha256: "0".repeat(64),
  }), { code: "PAYLOAD_TOO_LARGE" });
  assert.equal((await readdir(dataDir)).includes("scratch"), false);

  const id = await upload(phone, "s-a1", notes);
  const viewer = await (await pair("Viewer", ["viewer"])).connect();
  await assert.rejects(upload(viewer, "s-a1", notes), { code: "FORBIDDEN" });
  const other = await (await pair("Tablet")).connect();
  await assert.rejects(send(other, "s-a1", "not mine", { attachments: [id] }));
  await assert.rejects(send(phone, "s-tmp", "another session", { attachments: [id] }));
  meta.projectMeta["/work/a"] = { archived: true };
  await assert.rejects(send(phone, "s-a1", "", { attachments: [id] }), { code: "ARCHIVED" });
  assert.equal(turns.length, 0);

  // The upload survives the refusal, so the restored conversation can send it.
  meta.projectMeta["/work/a"] = {};
  await send(phone, "s-a1", "", { attachments: [id] });
  assert.equal(turns.length, 1);
});
