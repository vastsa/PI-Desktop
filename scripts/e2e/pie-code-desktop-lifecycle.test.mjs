import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";

import {
  attachCleanupError,
  stopChildProcess,
} from "./pie-code-desktop.mjs";

const skipSignals = process.platform === "win32";

function spawnNode(source) {
  const child = spawn(process.execPath, ["-e", source], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ready = new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    child.once("error", reject);
    lines.once("line", (line) => {
      lines.close();
      assert.equal(line, "ready");
      resolve();
    });
  });
  const exitPromise = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return { child, exitPromise, ready };
}

test("forced cleanup escalates from SIGTERM to SIGKILL", {
  skip: skipSignals,
  timeout: 5_000,
}, async () => {
  const { child, exitPromise, ready } = spawnNode(`
process.on("SIGTERM", () => {});
setInterval(() => {}, 1_000);
process.stdout.write("ready\\n");
`);
  await ready;
  try {
    const result = await stopChildProcess(child, exitPromise, {
      graceMs: 50,
      forceMs: 2_000,
      output: () => "ignored SIGTERM fixture",
    });
    assert.equal(result.escalated, true);
    assert.equal(result.signal, "SIGKILL");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exitPromise;
    }
  }
});

test("forced cleanup does not escalate when SIGTERM exits normally", {
  skip: skipSignals,
  timeout: 5_000,
}, async () => {
  const { child, exitPromise, ready } = spawnNode(`
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1_000);
process.stdout.write("ready\\n");
`);
  await ready;
  try {
    const result = await stopChildProcess(child, exitPromise, {
      graceMs: 2_000,
      forceMs: 2_000,
      output: () => "graceful fixture",
    });
    assert.equal(result.escalated, false);
    assert.equal(result.code, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exitPromise;
    }
  }
});

test("forced cleanup times out when the child never exits", async () => {
  const signals = [];
  const child = {
    exitCode: null,
    signalCode: null,
    kill(signal) {
      signals.push(signal);
      return true;
    },
  };
  await assert.rejects(
    stopChildProcess(child, new Promise(() => {}), {
      graceMs: 5,
      forceMs: 5,
      output: () => "unresponsive fixture",
    }),
    /did not exit after SIGKILL:\nunresponsive fixture/,
  );
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
});

test("cleanup preserves an earlier cause alongside the new cleanup error", () => {
  const primary = new Error("primary", { cause: new Error("earlier failure") });
  const cleanup = new Error("cleanup failure");
  const aggregate = attachCleanupError(primary, cleanup).cause;
  assert.ok(aggregate instanceof AggregateError);
  assert.deepEqual(
    aggregate.errors.map((error) => error.message),
    ["earlier failure", "cleanup failure"],
  );
});

test("cleanup preserves both non-Error thrown values", () => {
  const aggregate = attachCleanupError("primary value", "cleanup value");
  assert.ok(aggregate instanceof AggregateError);
  assert.deepEqual(aggregate.errors, ["primary value", "cleanup value"]);
});
