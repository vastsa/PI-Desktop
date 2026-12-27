import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Logger } from "../electron/main/logger.ts";
import { logProviderRetry } from "../electron/main/runtime/provider-retry-log.ts";

const fixture = {
  sessionId: "session", turnId: "turn", requestId: "request", parentToolCallId: "child",
  kind: "delegate", code: "NETWORK_ERROR", networkCode: "ECONNRESET", phase: "request",
  providerId: "relay", modelId: "model", receivedOutput: false, receivedHeaders: false,
  attempt: 37, elapsedMs: 120000, serverMs: 0, delayMs: 15000,
};

test("provider retries rotate in the existing category, keep correlation and discard arbitrary text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "retry-log-"));
  const app = join(dir, "logs", "app");
  try {
    await mkdir(app, { recursive: true });
    await writeFile(join(app, "provider.log"), Buffer.alloc(5 * 1024 * 1024));
    await writeFile(join(app, "provider.1.log"), "previous");
    await writeFile(join(app, "provider.2.log"), "oldest");
    const logger = new Logger(dir, "info");
    for (const event of ["started", "attempt", "recovery", "succeeded", "stopped"]) {
      logProviderRetry(logger, { ...fixture, event, reason: "cancelled", action: "online",
        message: "PRIVATE", error: { message: "PRIVATE" }, headers: { Authorization: "PRIVATE" },
        endpoint: "https://PRIVATE.invalid/", body: "PRIVATE", toolArguments: "PRIVATE" });
    }
    logProviderRetry(logger, { ...fixture, event: "attempt", networkCode: "Bearer PRIVATE", modelId: "https://PRIVATE",
      action: "PRIVATE", providerStatus: { raw: "PRIVATE" }, elapsedMs: "PRIVATE" });
    logProviderRetry(logger, { ...fixture, event: "PRIVATE" });
    const text = await readFile(join(app, "provider.log"), "utf8");
    assert.doesNotMatch(text, /PRIVATE/);
    const records = text.trim().split("\n").map(line => JSON.parse(line));
    assert.equal(records.length, 6);
    const stop = records[4];
    assert.equal(stop.event, "provider.retry.stopped");
    for (const key of ["requestId", "sessionId", "turnId", "parentToolCallId", "code"]) assert.equal(stop[key], fixture[key]);
    assert.equal(stop.data.reason, "cancelled");
    assert.equal(stop.data.networkCode, "ECONNRESET");
    assert.equal(stop.data.attempt, 37);
    assert.equal(stop.data.receivedOutput, false);
    assert.equal(await readFile(join(app, "provider.2.log"), "utf8"), "previous");
    assert.equal((await readdir(app)).length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
