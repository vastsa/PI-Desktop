import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { register } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSshAskpass } = await import("../electron/main/remote/ssh-askpass.ts");
const run = promisify(execFile);
const password = "  fixture 密码 %!&^$  ";

async function fixture(context) {
  const dir = await mkdtemp(join(tmpdir(), "pi askpass "));
  context.after(() => rm(dir, { recursive: true, force: true }));
  if (process.platform !== "win32") {
    const previous = process.env.PI_DESKTOP_HOST_BIN;
    process.env.PI_DESKTOP_HOST_BIN = process.execPath;
    context.after(() => {
      if (previous === undefined) delete process.env.PI_DESKTOP_HOST_BIN;
      else process.env.PI_DESKTOP_HOST_BIN = previous;
    });
  }
  const material = await createSshAskpass(password, { dir, platform: "win32" });
  context.after(() => material.dispose());
  return { ...material, dir };
}

test("Windows askpass only answers authenticated helpers and closes pending requests on disposal", async (context) => {
  const { env, dir, dispose } = await fixture(context);
  assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
  assert.equal(Object.values(env).some((value) => value.includes(password)), false);
  assert.equal(env.PI_SSH_ASKPASS_SECRET, undefined);
  assert.deepEqual(await readdir(dir), []);
  const path = env.PI_DESKTOP_SSH_ASKPASS_PIPE;
  const token = env.PI_DESKTOP_SSH_ASKPASS_TOKEN;
  const request = async (proof) => {
    const socket = connect(path);
    socket.write(proof.slice(0, 8));
    socket.write(proof.slice(8));
    let reply = "";
    for await (const chunk of socket) reply += chunk.toString();
    return reply;
  };
  assert.equal(await request("x".repeat(token.length)), "");
  assert.deepEqual(await Promise.all([request(token), request(token)]), [password + "\n", password + "\n"]);
  const pending = connect(path);
  await once(pending, "connect");
  pending.on("error", () => {});
  const closed = new Promise((resolve) => pending.once("close", resolve));
  await dispose();
  await closed;
  await assert.rejects(request(token), { code: "ENOENT" });
});

test("Windows OpenSSH invokes the native helper without booting the database", {
  skip: process.platform !== "win32", timeout: 45_000,
}, async (context) => {
  const { env, dir, dispose } = await fixture(context);
  const options = { env: { ...process.env, ...env, PI_DESKTOP_DATA_DIR: join(dir, "unused") }, timeout: 10_000 };
  const prompt = ["user@example.test's password: "];
  const reply = await run(env.SSH_ASKPASS, prompt, options);
  assert.equal(reply.stdout, password + "\n");
  assert.equal(reply.stderr, "");
  await assert.rejects(run(env.SSH_ASKPASS, prompt, {
    ...options, env: { ...options.env, SSH_ASKPASS_PROMPT: "confirm" },
  }), { stdout: "" });
  assert.deepEqual(await readdir(dir), []);
  const key = join(dir, "fixture");
  await run("ssh-keygen", ["-q", "-t", "ed25519", "-f", key], options);
  const read = ["-y", "-f", key];
  assert.match((await run("ssh-keygen", read, options)).stdout, /^ssh-ed25519 /);
  await dispose();
  await assert.rejects(run("ssh-keygen", read, options), { stdout: "" });
});
