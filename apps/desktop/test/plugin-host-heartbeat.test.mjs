import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");
const preload = pathToFileURL(join(here, "helpers/fake-parent-port-preload.mjs")).href;
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE } = await import(
  "../electron/main/plugin-crash-supervisor.ts"
);

function writeFixturePlugin() {
  const dir = mkdtempSync(join(tmpdir(), "pi-host-heartbeat-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "fixture.heartbeat",
      name: "Heartbeat",
      version: "0.0.1",
      main: "main.js",
    }),
    "utf8",
  );
  writeFileSync(
    join(dir, "main.js"),
    "module.exports = { onLoad() { setInterval(() => {}, 1000); } };",
    "utf8",
  );
  return dir;
}

function forkHostWithParentPort(extraEnv) {
  return fork(hostProcessEntry, [], {
    execArgv: ["--import", preload],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...process.env,
      PI_PLUGIN_PING_INTERVAL_MS: "200",
      PI_PLUGIN_PING_MISSES: "1",
      ...extraEnv,
    },
  });
}

test("host exits 75 with parent-unresponsive counters when pongs stop", async () => {
  const dir = writeFixturePlugin();
  const child = forkHostWithParentPort();
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  const exited = once(child, "exit");

  child.send({
    t: "init",
    id: 1,
    pluginId: "fixture.heartbeat",
    pluginPath: dir,
    main: "main.js",
  });
  const initReply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("init reply timed out")), 5000);
    child.on("message", (message) => {
      const frame = message?.__fakeParentPort;
      if (frame?.t !== "res") return;
      clearTimeout(timer);
      resolve(frame);
    });
  });
  assert.equal(initReply.ok, true, "fixture plugin should load");

  // Pings are deliberately left unanswered; the host must report why it exits.
  const [code, signal] = await exited;
  assert.equal(signal, null);
  assert.equal(code, PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  assert.match(
    stderr.join(""),
    /plugin host: parent unresponsive after 2 missed pings \(heartbeat timeout: pingMisses=1 pingIntervalMs=200 sinceLastPongMs=\d+\)/,
  );
});
