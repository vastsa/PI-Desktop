import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, symlink, mkdir } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { browser, createLanServer, desktop } from "./helpers/lan-webui-fixture.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/iVQAAAAASUVORK5CYII=", "base64");
const turnPath = "/v1/sessions/s-a1/turns";

function prompt(files, { text = "", queue = false } = {}) {
  const form = new FormData();
  form.set("text", text);
  form.set("queue", queue ? "1" : "0");
  for (const [name, bytes, type] of files) form.append("files", new Blob([bytes], { type }), name);
  return form;
}

async function setup(t) {
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "lan-attachments-"));
  const fixture = desktop({ dataDir });
  const server = createLanServer({ handler: fixture.workspace, assets: new Map() });
  const { port } = await server.start("127.0.0.1", 0);
  t.after(async () => {
    await server.stop();
    fixture.workspace.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${port}`;
  const phone = browser(origin);
  const { value: code } = server.issueCode();
  assert.equal((await phone.request("POST", "/pair", { code })).status, 200);
  const me = await phone.signIn();
  const send = (form, path = turnPath, key = randomUUID()) => phone.request("POST", path, form, { "Idempotency-Key": key });
  return { ...fixture, dataDir, server, phone, origin, me: me.body, send };
}

test("rejects an unauthenticated upload before its bounded body finishes without cutting the connection", { timeout: 5000 }, async (t) => {
  const { origin, turns, dataDir } = await setup(t);
  const body = "--lan\r\nContent-Disposition: form-data; name=\"text\"\r\n\r\nfixture\r\n--lan--\r\n";
  const { outgoing, response } = await new Promise((resolve, reject) => {
    const outgoing = request(`${origin}${turnPath}`, {
      method: "POST",
      headers: { Connection: "keep-alive", "Content-Type": "multipart/form-data; boundary=lan", "Content-Length": Buffer.byteLength(body) },
    }, (response) => resolve({ outgoing, response }));
    outgoing.on("error", reject);
    outgoing.flushHeaders();
  });
  assert.equal(response.statusCode, 401);
  assert.equal(response.headers.connection, "keep-alive");
  outgoing.end(body);
  let text = "";
  for await (const chunk of response) text += chunk;
  assert.deepEqual(JSON.parse(text), { code: "UNAUTHORIZED" });
  assert.deepEqual(turns, []);
  assert.deepEqual(await readdir(dataDir), []);
});

test("a paired browser sends local file bytes through the desktop attachment pipeline", async (t) => {
  const { send, phone, turns, dataDir, recorded } = await setup(t);
  const chat = (await phone.request("GET", "/v1/sessions/s-a1")).body;
  assert.equal(chat.attachmentLimits.count, 5);
  const key = randomUUID();
  const files = [["notes.txt", "local fixture", "text/plain"], ["pixel.png", png, "application/octet-stream"]];
  const result = await send(prompt(files), turnPath, key);
  assert.equal(result.status, 200);
  assert.deepEqual(await send(prompt(files), turnPath, key), result, "a new multipart boundary does not repeat the turn");
  assert.equal((await send(prompt(files, { text: "different input" }), turnPath, key)).body.code, "CONFLICT");
  assert.equal((await phone.request("POST", turnPath, { text: "different encoding" }, { "Idempotency-Key": key })).body.code, "CONFLICT");
  assert.equal(turns.length, 1);
  const { input } = turns[0].params;
  assert.equal(input.text, "");
  assert.equal(input.userMessageId, key);
  assert.deepEqual(input.attachments.map(({ name, kind, mimeType }) => [name, kind, mimeType]), [
    ["notes.txt", "file", "text/plain"], ["pixel.png", "image", "image/png"],
  ]);
  const scratch = join(await realpath(dataDir), "scratch", "s-a1") + sep;
  assert.ok(input.attachments.every(({ path }) => path.startsWith(scratch)));
  assert.equal(await readFile(input.attachments[0].path, "utf8"), "local fixture");
  assert.deepEqual(await readFile(input.attachments[1].path), png);

  // The real Desktop attachment preparer, with vision chosen as the fixture's model capability.
  const prepare = (await import("../electron/main/prompt-attachments.ts")).preparePromptAttachments;
  const native = await prepare(dataDir, "s-a1", undefined, input.attachments, true, "");
  assert.equal(native[0].fallbackPath, input.attachments[0].path);
  assert.equal(native[1].inlineData, png.toString("base64"));
  recorded.set("s-a1", [{ id: key, role: "user", content: "", attachments: native.map(({ message }) => message) }]);
  const history = (await phone.request("GET", "/v1/sessions/s-a1/history")).body;
  assert.deepEqual(history.items.at(-1).attachments.map(({ name, kind }) => [name, kind]), [["notes.txt", "file"], ["pixel.png", "image"]]);
  assert.doesNotMatch(JSON.stringify(history), /attachments\/|scratch\/|base64|local fixture/);

  const queued = await send(prompt([["fake.png", "not an image", "image/png"]], { text: "next", queue: true }));
  assert.equal(queued.status, 200);
  assert.equal(turns[1].params.admission, "queue");
  assert.equal(turns[1].params.input.attachments[0].kind, "file", "client MIME cannot cause image inlining");
  const queue = (await phone.request("GET", "/v1/sessions/s-a1")).body.queue;
  assert.deepEqual(queue[0].attachments.map(({ name, kind }) => [name, kind]), [["fake.png", "file"]]);
});

test("rejects invalid uploads and writes nothing for other workspace scopes", async (t) => {
  const { send, phone, origin, dataDir, meta, turns } = await setup(t);
  const form = () => prompt([["notes.txt", "data", "text/plain"]]);
  assert.equal((await browser(origin).request("POST", turnPath, form())).status, 401);
  assert.equal((await phone.request("POST", turnPath, form(), { "X-CSRF-Token": "" })).body.code, "CSRF");
  assert.equal((await phone.request("POST", turnPath, form(), { Origin: "http://foreign.example" })).body.code, "FORBIDDEN_ORIGIN");
  assert.equal((await phone.request("POST", turnPath, form())).status, 400, "key is required only for multipart sends");
  assert.equal((await send(form(), "/v1/sessions/s-ssh/turns")).status, 404);
  assert.equal((await send(form(), "/v1/sessions/s-plan/turns")).body.code, "READ_ONLY");
  meta.projectMeta["/work/a"] = { archived: true };
  assert.equal((await send(form())).body.code, "ARCHIVED");
  meta.projectMeta["/work/a"] = {};
  assert.equal((await send(prompt([["one.txt", new Uint8Array(10 * 1024 * 1024 + 1), "text/plain"]]))).status, 413);
  assert.equal((await send(prompt(Array.from({ length: 6 }, (_, i) => [`${i}.txt`, "data", "text/plain"])))).status, 413);
  const tenMiB = new Uint8Array(10 * 1024 * 1024);
  assert.equal((await send(prompt([["a.txt", tenMiB], ["b.txt", tenMiB], ["c.txt", "x"]]))).status, 413);
  const extras = form();
  extras.set("path", "/not-a-target");
  assert.equal((await send(extras)).status, 400);
  assert.equal((await phone.request("POST", turnPath, { text: "bad", attachments: [{ path: "/not-a-target" }] })).status, 400);
  assert.equal(turns.length, 0);
  assert.deepEqual(await readdir(dataDir), []);
});

test("never writes through a pre-existing symlink in the session scratch path", { skip: process.platform === "win32" }, async (t) => {
  const { send, dataDir, turns } = await setup(t);
  const other = join(dataDir, "outside");
  await mkdir(other);
  await mkdir(join(dataDir, "scratch"));
  await symlink(other, join(dataDir, "scratch", "s-a1"));
  const result = await send(prompt([["notes.txt", "data", "text/plain"]]));
  assert.equal(result.status, 409);
  assert.deepEqual(await readdir(other), []);
  assert.equal(turns.length, 0);
});

test("discards a snapshot if turn admission refuses it before dispatch", async (t) => {
  const { send, activeTurns, dataDir } = await setup(t);
  activeTurns.set("s-a1", "previous-turn");
  const rejected = await send(prompt([["notes.txt", "data", "text/plain"]]));
  assert.equal(rejected.body.code, "BUSY");
  assert.deepEqual((await readdir(join(dataDir, "scratch", "s-a1"))).filter((entry) => entry.startsWith("lan-")), []);
});

test("revoking the device during upload admission discards the snapshot", { timeout: 5000 }, async (t) => {
  const { send, server, dataDir, me, turns, workspaceDeps } = await setup(t);
  const validating = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.after(() => resume.resolve());
  const host = workspaceDeps.getHost();
  const call = host.call.bind(host);
  let listings = 0;
  t.mock.method(host, "call", async (method, params) => {
    if (method === "session.list" && ++listings === 2) {
      validating.resolve();
      await resume.promise;
    }
    return call(method, params);
  });
  const upload = send(prompt([["report.txt", "private fixture", "text/plain"]]));
  await validating.promise;
  server.revoke(me.access.deviceId);
  resume.resolve();
  assert.equal((await upload).status, 401);
  assert.equal(turns.length, 0);
  assert.deepEqual(await readdir(join(dataDir, "scratch", "s-a1")), []);
});
