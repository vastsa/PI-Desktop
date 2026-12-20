import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname } from "node:path";

import { IPC } from "../../packages/shared/dist/protocol.js";
import { waitFor } from "./wait.mjs";

const DESKTOP_TIMEOUT_MS = 30_000;
const DESKTOP_POLL_MS = 200;
const QUIT_LABELS = ["Quit"];

export async function launchPieCodeDesktop({
  executable,
  args = [],
  cwd = dirname(executable),
  env,
  detached = false,
} = {}) {
  assert.ok(executable, "Pie Code executable is required.");
  let output = "";
  const child = spawn(
    executable,
    ["--remote-debugging-port=0", ...args],
    { cwd, env, detached, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      output += chunk;
    });
  }
  let socket;
  let exitResult;
  const exitPromise = new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("exit", (code, signal) => {
      exitResult = { code, signal };
      resolveExit(exitResult);
    });
  });
  // A spawn failure can settle this observer before anyone waits for exit.
  void exitPromise.catch(() => {});

  try {
    await once(child, "spawn");
    const port = await waitFor(
      () => {
        if (exitResult) {
          throw new Error(
            `Pie Code exited before its debugger started: ${output.slice(-4000)}`,
          );
        }
        return /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1];
      },
      DESKTOP_TIMEOUT_MS,
      "Pie Code desktop debugger",
      DESKTOP_POLL_MS,
    );
    const renderer = await waitFor(
      async () => {
        if (exitResult) {
          throw new Error(
            `Pie Code exited before opening its window: ${output.slice(-4000)}`,
          );
        }
        const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(
          (response) => response.json(),
        );
        return pages.find(
          (page) =>
            page.type === "page" && /renderer\/index\.html$/.test(page.url),
        );
      },
      DESKTOP_TIMEOUT_MS,
      "Pie Code desktop renderer",
      DESKTOP_POLL_MS,
    );
    socket = new WebSocket(renderer.webSocketDebuggerUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => {
        rejectOpen(new Error("Desktop debugger connection timed out."));
      }, 10_000);
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolveOpen();
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          rejectOpen(new Error("Desktop debugger connection failed."));
        },
        { once: true },
      );
    });
    let sequence = 0;
    const cdp = async (method, params) => {
      const id = ++sequence;
      const reply = await new Promise((resolveReply, rejectReply) => {
        const timer = setTimeout(() => {
          socket.removeEventListener("message", receive);
          rejectReply(new Error("Desktop evaluation timed out."));
        }, 10_000);
        function receive(event) {
          const value = JSON.parse(event.data);
          if (value.id !== id) return;
          socket.removeEventListener("message", receive);
          clearTimeout(timer);
          resolveReply(value);
        }
        socket.addEventListener("message", receive);
        socket.send(JSON.stringify({ id, method, params }));
      });
      assert.ok(
        reply.result && !reply.result.exceptionDetails,
        JSON.stringify(reply),
      );
      return reply.result;
    };
    const evaluate = async (expression) =>
      (
        await cdp("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
        })
      ).result.value;
    await waitFor(
      () => evaluate('typeof window.piDesktop?.invoke === "function"'),
      DESKTOP_TIMEOUT_MS,
      "Pie Code preload IPC bridge",
      DESKTOP_POLL_MS,
    );
    const wire = (channel, ...values) =>
      evaluate(
        "window.piDesktop.invoke(..." +
          JSON.stringify([channel, ...values]) +
          ")",
      );
    const invoke = async (channel, ...values) => {
      const result = await wire(channel, ...values);
      assert.equal(result?.ok, true, channel + ": " + JSON.stringify(result));
      return result.data;
    };
    await waitFor(
      async () => (await wire(IPC.invoke.appGetVersion))?.data?.hostVersion,
      DESKTOP_TIMEOUT_MS,
      "Pie Code Host ready",
      DESKTOP_POLL_MS,
    );

    async function quit() {
      const failures = [];
      try {
        if (exitResult) {
          assertCleanExit(exitResult, output);
          return exitResult;
        }
        await invoke(IPC.invoke.appQuit);
        await waitFor(
          async () => {
            if (exitResult) return true;
            try {
              return await evaluate(`(() => {
                const dialog = document.querySelector('[role="dialog"][aria-labelledby="lifecycle-confirmation-title"]');
                const confirm = [...(dialog?.querySelectorAll("button") ?? [])]
                  .find(button => ${JSON.stringify(QUIT_LABELS)}.includes(button.textContent.trim()));
                if (!confirm) return false;
                confirm.click();
                return true;
              })()`);
            } catch (error) {
              if (exitResult) return true;
              throw error;
            }
          },
          20_000,
          "Pie Code quit confirmation",
          100,
        );
        const result = await waitForExit(
          exitPromise,
          10_000,
          "quit confirmation",
          () => output.slice(-4000),
        );
        assertCleanExit(result, output);
        return result;
      } catch (error) {
        failures.push(error);
      } finally {
        await finishCleanup(failures, forceStop);
      }
    }

    return {
      child,
      evaluate,
      cdp,
      wire,
      invoke,
      quit,
      forceStop,
      output: () => output,
    };
  } catch (error) {
    await finishCleanup([error], forceStop);
  }

  async function forceStop() {
    try {
      if (child.pid !== undefined) {
        await stopChildProcess(child, exitPromise, {
          output: () => output.slice(-4000),
        });
      }
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
      socket?.close();
    }
  }
}

function assertCleanExit(result, output) {
  assert.equal(
    result?.code,
    0,
    `Pie Code must exit normally before the next launch:\n${output.slice(-4000)}`,
  );
  assert.equal(result?.signal, null, "Pie Code quit was interrupted by a signal.");
}

export async function stopChildProcess(
  child,
  exitPromise,
  { graceMs = 5_000, forceMs = 5_000, output = () => "" } = {},
) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode, escalated: false };
  }
  child.kill("SIGTERM");
  try {
    return {
      ...(await waitForExit(exitPromise, graceMs, "SIGTERM", output)),
      escalated: false,
    };
  } catch (error) {
    if (!(error instanceof Error) || error.code !== "CHILD_EXIT_TIMEOUT") {
      throw error;
    }
  }
  child.kill("SIGKILL");
  return {
    ...(await waitForExit(exitPromise, forceMs, "SIGKILL", output)),
    escalated: true,
  };
}

export async function finishCleanup(failures, ...actions) {
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw failures.reduce(attachCleanupError);
}

export function attachCleanupError(primaryError, cleanupError) {
  if (!(primaryError instanceof Error)) {
    return new AggregateError(
      [primaryError, cleanupError],
      "Pie Code quit and cleanup failed.",
    );
  }
  primaryError.cause =
    primaryError.cause === undefined
      ? cleanupError
      : new AggregateError(
          [primaryError.cause, cleanupError],
          "Pie Code quit cleanup had multiple errors.",
        );
  return primaryError;
}

async function waitForExit(exitPromise, timeoutMs, signal, output) {
  let timer;
  try {
    return await Promise.race([
      exitPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(
            `Pie Code did not exit after ${signal}:\n${output()}`,
          );
          error.code = "CHILD_EXIT_TIMEOUT";
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
