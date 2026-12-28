/** Exercise rule updates across turns of the same production sidecar session. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OfflineSidecar, fixtureHost, isolatedEnv } from "./e2e/hosted-search-sidecar.mjs";

const bundle = fileURLToPath(new URL("../packages/agent-runtime/dist-bundle/sidecar.js", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "pi-retry-rules-"));
let requests = 0;
const server = createServer(async (req, res) => {
  for await (const _chunk of req) { /* Drain request. */ }
  if (++requests === 1) {
    res.writeHead(402, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Insufficient credits on this account" } }));
    return;
  }
  const chunk = (delta, finish_reason) => `data: ${JSON.stringify({
    id: "completion", object: "chat.completion.chunk", created: 1, model: "fixture-model",
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(chunk({ role: "assistant", content: "Recovered" }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
});
let sidecar;
try {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const child = spawn(process.execPath, [bundle], { cwd: dir, env: await isolatedEnv(dir), stdio: "pipe" });
  sidecar = new OfflineSidecar(child, dir, fixtureHost(), 20_000);
  const rule = { providerId: "fixture", statusCode: 402, keyword: "insufficient credits" };
  for (const [scenario, providerRetryRules, retry] of [
    ["default", undefined, false],
    ["other provider", [{ ...rule, providerId: "other" }], false],
    ["keyword mismatch", [{ ...rule, keyword: "expired" }], false],
    ["matching rule", [rule], true],
    ["removed rule", [], false],
  ]) {
    requests = 0;
    const records = [];
    sidecar.onProviderRetry = record => records.push(record);
    sidecar.allowProviderRetries = retry;
    sidecar.expectedProviderError = (error) => !retry && error?.code === "PROVIDER_ERROR" &&
      error.details?.providerStatus === 402 && /insufficient credits/i.test(error.message);
    const events = await sidecar.prompt({
      sessionId: "retry-rules", mode: "agent", thinkingLevel: "off", infiniteProviderRetry: false,
      providerRetryRules, scratchDir: dir, pluginTools: [], pluginSkills: [], trustedExtensions: [],
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: { id: "fixture", name: "Fixture", modelId: "fixture-model", apiKey: "fixture-only",
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiStyle: "chat_completions",
        supportsReasoning: false, supportedThinkingLevels: ["off"] },
    }, `Check gateway: ${scenario}`);
    assert.equal(requests, retry ? 2 : 1, scenario);
    assert.deepEqual(records.map(r => r.event), retry ? ["started", "attempt", "succeeded"] : []);
    if (retry) {
      assert.equal(records[1].providerStatus, 402);
      assert.ok(records.every(r => r.requestId === records[0].requestId && r.turnId === records[0].turnId));
      assert.doesNotMatch(JSON.stringify(records), /Insufficient credits|fixture-only|Check gateway|127\.0\.0\.1/i);
    }
    assert.equal(events.some(({ event }) => event.type === "status" && event.status.activity?.phase === "retrying"), retry);
    assert.equal(events.some(({ event }) => event.type === "message_end" && event.message.content === "Recovered"), retry);
    assert.equal(events.filter(({ event }) => event.type === "error").length, retry ? 0 : 1);
    console.log(`${scenario}: passed (${requests} requests)`);
  }
} finally {
  await sidecar?.stop();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(dir, { recursive: true, force: true });
}
