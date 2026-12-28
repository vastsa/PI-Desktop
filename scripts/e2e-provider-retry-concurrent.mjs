/** Three sessions share a production sidecar and one local gateway, not retry state. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OfflineSidecar, fixtureHost } from "./e2e/hosted-search-sidecar.mjs";

const bundle = fileURLToPath(new URL("../packages/agent-runtime/dist-bundle/sidecar.js", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "pi-retry-concurrent-"));
const requests = { socket: 0, limited: 0, healthy: 0 };
const hosts = new Map(Object.keys(requests).map(id => [id, fixtureHost()]));
const records = [];
let finishHealthy;
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const request = JSON.parse(raw);
  const session = Object.keys(requests).find(id => JSON.stringify(request.messages).includes(`fixture:${id}`));
  if (!session) return res.writeHead(400).end();
  const attempt = ++requests[session];
  if (session === "socket" && attempt <= 4) return req.socket.destroy();
  if (session === "limited") return res.writeHead(429, { "Retry-After": "120" }).end("Rate limited");
  const chunk = (delta, finish_reason) => `data: ${JSON.stringify({
    id: `completion-${session}`, object: "chat.completion.chunk", created: 1, model: "fixture-model",
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(chunk({ role: "assistant", content: `Completed ${session}` }, null));
  const finish = () => res.end(chunk({}, "stop") + "data: [DONE]\n\n");
  if (session === "healthy" && attempt === 2) finishHealthy = finish;
  else finish();
});
let sidecar;
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const host = (method, params) => {
    if (method === "plans.abort") return { ok: true };
    const session = params.sessionId ?? params.id;
    return (hosts.get(session) ?? hosts.get("healthy"))(method, params);
  };
  sidecar = await OfflineSidecar.start(bundle, dir, host, 25_000);
  sidecar.allowProviderRetries = true;
  sidecar.onProviderRetry = row => records.push(row);
  const prompt = sessionId => sidecar.prompt({
    sessionId, mode: "agent", thinkingLevel: "off", infiniteProviderRetry: true,
    scratchDir: dir, pluginTools: [], pluginSkills: [], trustedExtensions: [],
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    provider: { id: "fixture", name: "Fixture", modelId: "fixture-model", apiKey: "fixture-only",
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiStyle: "chat_completions",
      supportsReasoning: false, supportedThinkingLevels: ["off"] },
  }, `fixture:${sessionId}`);
  const owner = id => records.filter(row => row.sessionId === id);
  const run = Promise.all([prompt("socket"), prompt("limited")]);
  run.catch(error => sidecar.fail(error));
  await sidecar.waitFor(() => ["socket", "limited"].every(id => owner(id).some(row => row.event === "attempt")), "two outages");
  await prompt("healthy");
  const healthy = prompt("healthy");
  healthy.catch(error => sidecar.fail(error));
  await sidecar.waitFor(() => finishHealthy && owner("socket").some(row => row.event === "attempt" && row.attempt === 4), "live stream and network backoff");
  // The fourth local wait is 8 seconds: a 0–5 second reconnect hint always shortens it.
  for (const reason of ["resume", "online"]) await sidecar.call("agent.networkRestored", { reason });
  await sidecar.call("agent.abort", { sessionId: "limited", turnId: owner("limited")[0].turnId });
  finishHealthy();
  await Promise.all([run, healthy]);
  assert.deepEqual(requests, { socket: 5, limited: 1, healthy: 2 });
  assert.deepEqual(owner("healthy"), []);
  assert.deepEqual(owner("limited").map(row => row.event), ["started", "attempt", "stopped"]);
  assert.equal(owner("limited")[1].serverMs, 120_000);
  assert.equal(owner("limited")[2].code, "PROVIDER_RATE_LIMITED");
  assert.equal(owner("limited")[2].reason, "cancelled");
  assert.deepEqual(owner("socket").filter(row => row.event === "attempt").map(row => row.attempt), [1, 2, 3, 4]);
  assert.equal(owner("socket").filter(row => row.action === "resume" || row.action === "online").length, 1);
  assert.equal(owner("socket").at(-1).event, "succeeded");
  assert.equal(new Set(records.map(row => row.requestId)).size, 2);
  for (const id of ["socket", "healthy"]) {
    const completed = sidecar.events.filter(({ sessionId, event }) => sessionId === id && event.type === "message_end" && event.message.content === `Completed ${id}`);
    assert.equal(completed.length, id === "healthy" ? 2 : 1);
  }
  console.log("Concurrent recovery, Stop, duplicate wake and live stream isolation passed", requests);
} finally {
  await sidecar?.stop();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
