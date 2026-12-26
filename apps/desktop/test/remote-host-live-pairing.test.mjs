import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CHECK_HOST_SCHEMA, LIVE_HOST_PAIRING } from "../electron/main/remote/live-host-pairing.ts";

const program = CHECK_HOST_SCHEMA.split("<<'PI_SCHEMA' || result=$?\n")[1].split("\nPI_SCHEMA")[0];

test("the read-only preflight observes committed WAL migrations and refuses unreadable files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "remote-schema-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "pi.sqlite");
  const check = max => spawnSync(process.execPath, ["--no-warnings", "-", file, String(max)], { input: program }).status;
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=45");
    assert.equal(check(43), 42);
    assert.equal(check(45), 0);
    assert.equal(check(46), 0);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 45);
  } finally { db.close(); }
  await writeFile(file, "broken");
  assert.equal(check(46), 1);
});

test("an unresponsive owner never authorizes process termination or replacement", () => {
  assert.match(LIVE_HOST_PAIRING, /die host-in-use/);
  assert.doesNotMatch(LIVE_HOST_PAIRING, /kill (?!-0 )|nohup|>\s*"\$log"/);
});

test("the deployment gate distinguishes recycled PIDs from a live legacy Host", async t => {
  const home = await mkdtemp(join(tmpdir(), "pi-recycled-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const run = command => spawnSync("sh", ["-s"], {
    cwd: home, encoding: "utf8", env: { ...process.env, OWNER_COMMAND: command },
    input: `set -eu
base=.
pidfile=./pi-host.pid
log=./pi-host.log
err=./pi-host.err
echo $$ > "$pidfile"
echo $$ > "$base/admin.lock"
ps() { printf '%s\\n' "$OWNER_COMMAND"; }
die() { echo "$1"; exit 1; }
${LIVE_HOST_PAIRING}
echo idle`,
  });
  const recycled = run("node unrelated.js");
  assert.equal(recycled.status, 0, recycled.stderr);
  assert.equal(recycled.stdout.trim(), "idle");
  const active = run("node /home/user/.pi-desktop/pi-host/current/pi-host.js --port 0");
  assert.equal(active.status, 1);
  assert.equal(active.stdout.trim(), "host-in-use");
});

test("SSH bootstrap pairs twice through the same private socket and preserves startup files", {
  skip: process.platform !== "linux",
}, async t => {
  const { createServer } = await import("node:net");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { once } = await import("node:events");
  const { register } = await import("node:module");
  register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
  const { buildBootstrapScript, parseBootstrapOutput } = await import("../electron/main/remote/pi-host-bootstrap-script.ts");
  const { mkdir, chmod, readFile } = await import("node:fs/promises");
  const home = await mkdtemp("/tmp/pi-live-");
  const base = join(home, ".pi-desktop/pi-host");
  const work = join(base, ".bootstrap");
  const path = join(base, "admin.sock");
  await mkdir(work, { recursive: true, mode: 0o700 });
  await writeFile(join(work, "pi-host.log"), "PI_HOST_PAIRING_TOKEN old");
  await writeFile(join(work, "pi-host.pid"), String(process.pid));
  let count = 0;
  const server = createServer({ allowHalfOpen: true }, socket => {
    let request = "";
    socket.on("data", chunk => { request += chunk; });
    socket.on("end", () => {
      assert.deepEqual(JSON.parse(request), { op: "pairing.issue" });
      const ready = { hostId: "owner", host: "127.0.0.1", port: 4200, version: "2.0.0", pairingProtocol: 1 };
      socket.end(JSON.stringify({ ok: true, live: { ready, pairing: { token: `fresh-${++count}` } } }));
    });
  });
  t.after(async () => { server.close(); await rm(home, { recursive: true, force: true }); });
  server.listen(path);
  await once(server, "listening");
  await chmod(path, 0o600);
  const script = buildBootstrapScript({ version: "1.0.0", expectedSha256: "", artifactName: "unused", artifactUrl: "unused",
    bundleDir: "unused", port: 0, pairingLifetimeMs: 60000, readyTimeoutSec: 1 });
  const run = () => promisify(execFile)("sh", ["-c", script], { env: { ...process.env, HOME: home }, timeout: 15000 });
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map(r => parseBootstrapOutput(r.stdout).pairing.token).sort(), ["fresh-1", "fresh-2"]);
  assert.equal(await readFile(join(work, "pi-host.pid"), "utf8"), String(process.pid));
  assert.equal(await readFile(join(work, "pi-host.log"), "utf8"), "PI_HOST_PAIRING_TOKEN old");
  await chmod(path, 0o666);
  await assert.rejects(run, error => parseBootstrapOutput(error.stdout).failure === "host-in-use");
  assert.equal(count, 2);
});
