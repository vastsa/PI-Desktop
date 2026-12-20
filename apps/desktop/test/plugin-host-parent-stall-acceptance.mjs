/**
 * Acceptance: a plugin host that stops hearing pongs from a stalled main
 * process exits with status 75 (EX_TEMPFAIL), so the parent can tell a stall
 * apart from a crash and reload the plugin (issue #2868).
 *
 * The unit tests fake the child process; this script forks the real
 * `electron/main/plugin-host-process.mjs` under Electron's `utilityProcess`
 * and blocks the Electron main thread past the heartbeat budget, then checks
 * the exit status the parent observed.
 *
 * Run from apps/desktop (requires `electron` from devDependencies):
 *
 *     node test/plugin-host-parent-stall-acceptance.mjs
 *
 * Exit code 0 = accepted, 1 = rejected (with the reason on stderr). No app
 * build is needed: the broker forks the host entry directly with a fixture
 * plugin.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(join(here, ".."));
const hostEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

const STALL_EXIT_CODE = 75;
// 1s interval, 2 misses: the host exits on the third missed ping (~3s).
const PING_INTERVAL_MS = 1000;
const PING_MISSES = 2;
// Longer than the miss budget so the host gives up while the parent is stuck.
const STALL_MS = PING_INTERVAL_MS * (PING_MISSES + 2) + 1000;
const WAIT_MS = STALL_MS + 10000;

function fail(message) {
  process.stderr.write(`ACCEPTANCE FAIL: ${message}\n`);
  if (brokerOutput) process.stderr.write(`--- electron output ---\n${brokerOutput}\n`);
  process.exit(1);
}

function findElectronBinary() {
  if (process.env.ELECTRON_BIN) return process.env.ELECTRON_BIN;
  try {
    const require = createRequire(join(desktopRoot, "package.json"));
    return require("electron");
  } catch {
    return null;
  }
}

function writeBrokerMain(dir) {
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "fixture.parentstall",
      name: "ParentStall",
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
  writeFileSync(
    join(dir, "broker.cjs"),
    `const { app, utilityProcess } = require("electron");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const dir = __dirname;
let answered = 0;
let stalled = false;

app.whenReady().then(() => {
  const child = utilityProcess.fork(${JSON.stringify(hostEntry)}, [], {
    serviceName: "fixture-parent-stall",
    stdio: "inherit",
    env: {
      ...process.env,
      PI_PLUGIN_PING_INTERVAL_MS: String(${PING_INTERVAL_MS}),
      PI_PLUGIN_PING_MISSES: String(${PING_MISSES}),
    },
  });
  child.on("message", (message) => {
    if (message && message.t === "ping") {
      answered += 1;
      writeFileSync(join(dir, "pings-answered"), String(answered));
      if (!stalled && existsSync(join(dir, "stall"))) {
        // Block the main thread: the host's pings stop being answered.
        stalled = true;
        const end = Date.now() + ${STALL_MS};
        while (Date.now() < end) {}
        writeFileSync(join(dir, "stall-done"), String(Date.now()));
      }
      child.postMessage({ t: "pong", id: message.id });
    } else {
      process.stdout.write("host: " + JSON.stringify(message) + "\\n");
    }
  });
  child.on("exit", (code) => {
    writeFileSync(join(dir, "host-exit"), String(code));
  });
  child.postMessage({
    t: "init",
    id: 1,
    pluginId: "fixture.parentstall",
    pluginPath: dir,
    main: "main.js",
  });
});
`,
    "utf8",
  );
  return join(dir, "broker.cjs");
}

function waitFor(predicateFile, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolvePromise, rejectPromise) => {
    const tick = () => {
      try {
        const content = readFileSync(predicateFile, "utf8").trim();
        if (content) return resolvePromise(content);
      } catch {
        // Not written yet.
      }
      if (Date.now() > deadline) return rejectPromise(new Error(`timed out waiting for ${predicateFile}`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

const electronBin = findElectronBinary();
if (!electronBin || !existsSync(String(electronBin))) {
  fail(
    "electron binary not found — run `pnpm install` in apps/desktop first, " +
      "or set ELECTRON_BIN. This acceptance must run in an environment with " +
      "the real Electron runtime (it cannot run in a sandbox without Electron).",
  );
}

const dir = mkdtempSync(join(tmpdir(), "pi-parent-stall-"));
const brokerMain = writeBrokerMain(dir);
// Electron refuses to start as root without this flag (Linux CI containers).
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const electron = spawn(String(electronBin), [...(isRoot ? ["--no-sandbox"] : []), brokerMain], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "" },
});
let brokerOutput = "";
electron.stdout.on("data", (chunk) => {
  brokerOutput += String(chunk);
});
electron.stderr.on("data", (chunk) => {
  brokerOutput += String(chunk);
});

try {
  // Healthy first: the host stays alive while the parent answers pings.
  await waitFor(join(dir, "pings-answered"), 15000);
  if (existsSync(join(dir, "host-exit"))) {
    fail(`host exited before the parent stalled (exit ${readFileSync(join(dir, "host-exit"), "utf8")})`);
  }
  process.stdout.write("phase 1 OK: healthy parent answered pings; host alive\n");

  // Block the main thread past the miss budget.
  writeFileSync(join(dir, "stall"), "1", "utf8");
  const exitCode = await waitFor(join(dir, "host-exit"), WAIT_MS);
  if (exitCode !== String(STALL_EXIT_CODE)) {
    fail(`host exited with ${exitCode} after the stall, expected ${STALL_EXIT_CODE}`);
  }
  process.stdout.write(`phase 2 OK: stalled parent saw host exit ${exitCode}\n`);
  process.stdout.write("ACCEPTANCE PASS\n");
  electron.kill("SIGKILL");
  process.exit(0);
} catch (error) {
  electron.kill("SIGKILL");
  fail(error?.message ?? String(error));
}
