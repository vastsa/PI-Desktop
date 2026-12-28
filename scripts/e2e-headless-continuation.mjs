// Real pi-host, WebSocket, sidecar, host-core and child commands. Only the
// provider is scripted. Use an isolated profile, including the sidecar home.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { channel } from "node:diagnostics_channel";
import { mock } from "node:test";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { RacpClient, wsClientTransport } from "../packages/racp/dist/index.js";

const dataDir = await mkdtemp(join(tmpdir(), "pi-request-"));
process.env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
process.env.HOME = process.env.USERPROFILE = dataDir;
const { startPiHost } = await import("../apps/pi-host/dist/app.js");
const { parseArgs, resolveConfig } = await import("../apps/pi-host/dist/config.js");
const project = join(dataDir, "project");
await mkdir(project);
await writeFile(join(project, "job.cjs"), `const fs = require("node:fs");
const stage = process.argv[2];
const poll = setInterval(() => {
  if (!fs.existsSync("release-" + stage)) return;
  clearInterval(poll);
  const value = new Date().toISOString();
  fs.writeFileSync("result-" + stage, value);
  console.log(value);
}, 50);
setTimeout(() => process.exit(1), 60000).unref();`);
const revoke = process.argv.includes("--revoke");
const delegate = process.argv.includes("--delegate");
const failEvent = process.argv.find(arg => arg.startsWith("--fail-ingest="))?.split("=")[1];
const worker = Promise.withResolvers();
let round = 0, failure, app, client;
let promoted = 0, ordinary = 0, workers = 0;
async function respond(messages) {
  const user = JSON.stringify(messages.findLast(row => row.role === "user")?.content);
  if (failEvent) {
    assert.ok(++round <= 2, "duplicate prompt");
    assert.match(user, round === 1 ? /First question/ : /Second question/);
    if (round === 1) await worker.promise;
    return { content: round === 1 ? "Durable answer." : "Queue advanced." };
  }
  if (delegate && user?.includes("Worker question")) {
    assert.equal(++workers, 1);
    await worker.promise;
    return { content: "Worker result." };
  }
  if (delegate && messages.at(-1).role === "user" && user?.includes("Promoted question")) {
    assert.equal(++promoted, 1);
    return { content: "Promoted answer." };
  }
  if (delegate && user?.includes("Ordinary question")) {
    assert.equal(round, 3);
    assert.equal(++ordinary, 1);
    return { content: "Ordinary answer." };
  }
  const step = round++;
  if (delegate) {
    if (step === 0) return { tool_calls: [{ index: 0, id: "delegate", type: "function", function: {
      name: "Task", arguments: JSON.stringify({ agent: "explorer", task: "Worker question", description: "inspect" }),
    } }] };
    if (step === 1) return { content: "Waiting for the delegate." };
    assert.equal(step, 2);
    assert.equal(messages.at(-1).role, "tool");
    assert.match(messages.at(-1).content, /Worker result/);
    return { content: "Report delivered." };
  }
  return shell(messages, step);
}
async function shell(messages, step) {
  assert.ok(step <= 4, "duplicate prompt");
  assert.equal(messages.filter(row => row.role === "user").length, 1);
  const tail = messages.at(-1);
  if (step === 2 || step === 4) {
    assert.equal(tail.role, "tool");
    assert.match(tail.tool_call_id, /^background-completion-/);
    assert.ok(tail.content.includes(await readFile(join(project, "result-" + step / 2), "utf8")));
  }
  const delta = { role: "assistant" };
  if (step === 0 || step === 2) {
    const n = 1 + step / 2;
    delta.tool_calls = [{ index: 0, id: "job-" + n, type: "function", function: {
      name: "Bash", arguments: JSON.stringify({ command: "node job.cjs " + n }),
    } }];
  } else if (step === 4) delta.content = "Both jobs finished.";
  else {
    assert.equal(JSON.parse(tail.content).delivery, "on_settle");
    delta.content = "Waiting for the result.";
  }
  return delta;
}

const provider = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { messages, model } = JSON.parse(raw);
    const delta = { role: "assistant", ...await respond(messages) };
    const step = round;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (value, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: "fixture-" + step, object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta: value, finish_reason }],
    })}\n\n`);
    send(delta);
    send({}, delta.tool_calls ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  } catch (error) { failure = error; res.writeHead(400); res.end("fixture failed"); }
});

try {
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const hostBinary = resolveHostBinary();
  const host = new Host(hostBinary, dataDir, { quiet: true });
  let sessionId;
  await host.start();
  try {
    if (process.platform === "win32") await host.call("settings.set", { defaultCommandShell: "cmd" });
    const { provider: row } = await host.call("providers.create", {
      name: "Test", vendorKey: "custom", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, authKind: "api_key_and_base_url",
      defaultModelId: "fixture", secretValue: "local-fixture", apiStyle: "chat_completions",
    });
    const { session } = await host.call("session.create", {
      title: "Test", mode: "agent", providerId: row.id, modelId: "fixture", projectPath: project,
    });
    sessionId = session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
  } finally { await host.stop(); }
  const config = resolveConfig(parseArgs(["--host-core", hostBinary, "--data-dir", dataDir, "--browse-root", dataDir, "--port", "0"]));
  const slowRestart = process.argv.includes("--slow-sidecar");
  const restart = slowRestart || process.argv.includes("--restart-sidecar");
  if (slowRestart) {
    const entry = pathToFileURL(config.sidecarEntry).href;
    config.sidecarEntry = join(dataDir, "delayed-sidecar.mjs");
    await writeFile(config.sidecarEntry, `
      import { existsSync } from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      if (existsSync(${JSON.stringify(join(dataDir, "delay-restart"))})) await delay(5500);
      await import(${JSON.stringify(entry)});
    `);
  }
  const hostLoss = process.argv.includes("--restart-host");
  // Observe only this test process's children, after the seeding Host exited.
  const children = [];
  const spawns = channel("child_process");
  const observe = ({ process: child }) => child.once("spawn", () => {
    if (hostLoss ? child.spawnfile === config.hostCoreBinary : child.spawnargs.includes(config.sidecarEntry)) {
      children.push(child);
    }
  });
  if (restart || hostLoss) spawns.subscribe(observe);
  async function crash() {
    assert.equal(children.length, 1);
    assert.ok(children[0].kill("SIGKILL"));
    const deadline = Date.now() + 15000;
    while (children.length === 1 && Date.now() < deadline) await delay(50);
    spawns.unsubscribe(observe);
    assert.equal(children.length, 2, "supervisor must start a replacement");
  }
  app = await startPiHost(config);
  const url = `ws://127.0.0.1:${app.address.port}/v1/racp/ws`;
  async function connect(token) {
    client = new RacpClient({ transport: wsClientTransport({ url, token }), client: { name: "fixture", version: "1" } });
    const init = await client.connect();
    assert.equal(init.capabilities.requestStatus, true);
  }
  await connect((await app.issuePairingToken(60000)).token);
  const { deviceToken, deviceId } = await client.request("connection/pair", { deviceLabel: "fixture" });
  await client.close();
  await connect(deviceToken);
  let injected = false;
  if (failEvent) {
    const ingest = app.agentHost.ingest.bind(app.agentHost);
    mock.method(app.agentHost, "ingest", (envelope, meta) => {
      const event = envelope.event;
      if (!injected && !envelope.parentToolCallId && event.type === failEvent &&
          (event.type !== "message_end" || event.message.role === "assistant")) {
        injected = true;
        throw new Error("injected " + failEvent);
      }
      return ingest(envelope, meta);
    });
  }
  const text = failEvent ? "First question" : delegate ? "Delegate and wait." : "Run both jobs.";
  const { turn } = await client.request("turn/start", {
    sessionId, input: { text }, context: { requestId: "call", idempotencyKey: "once" },
  });
  async function until(status, count, requestId = turn.id) {
    const deadline = Date.now() + 45000;
    do {
      if (failure) throw failure;
      const { request } = await client.request("request/get", { sessionId, requestId });
      assert.equal(request.requestId, requestId);
      if (request.status === status && (count === undefined || round === count)) return console.log(status, round);
      if (["completed", "failed", "interrupted"].includes(request.status)) assert.fail(JSON.stringify(request));
      await delay(100);
    } while (Date.now() < deadline);
    assert.fail("timeout awaiting " + status + " at round " + round);
  }
  const queue = async text => (await client.request("turn/start", {
    sessionId, admission: "queue", input: { text }, context: { requestId: text, idempotencyKey: text },
  })).turn;
  let next;
  if (failEvent) {
    next = await queue("Second question");
    assert.equal(next.status, "queued");
    worker.resolve();
    await until("completed");
    assert.equal(injected, true);
  } else {
    await until("waiting_background", 2);
    await assert.rejects(client.request("request/get", { sessionId: "other", requestId: turn.id }),
      error => error.code === "NOT_FOUND");
  }
  assert.equal((await client.request("turn/get", { turnId: turn.id })).turn.status, "completed");
  if (next) {
    await until("completed", 2, next.id);
    assert.equal((await client.request("turn/get", { turnId: next.id })).turn.status, "completed");
  } else if (hostLoss) {
    await crash();
    await writeFile(join(project, "release-1"), "");
    await until("interrupted", 2);
  } else if (revoke) {
    await client.close();
    await connect((await app.issuePairingToken(60000)).token);
    const second = await client.request("connection/pair", { deviceLabel: "observer" });
    await client.close();
    await connect(second.deviceToken);
    assert.equal((await client.request("session/revoke", { deviceId })).revoked, true);
    await writeFile(join(project, "release-1"), "");
    await until("interrupted", 2);
  } else if (delegate) {
    const later = await queue("Ordinary question");
    const first = await queue("Promoted question");
    assert.equal(later.status, "queued");
    await client.request("turn/prioritize", { turnId: first.id });
    await until("completed", 2, first.id);
    assert.equal(promoted, 1);
    await until("waiting_background", 2);
    assert.equal(ordinary, 0);
    worker.resolve();
    await until("completed", 3);
    await until("completed", 3, later.id);
    assert.equal(ordinary, 1);
  } else {
    await client.close();
    if (slowRestart) await writeFile(join(dataDir, "delay-restart"), "");
    if (restart) await crash();
    if (slowRestart) {
      // Outlast both the next polling interval and the snapshot retry budget.
      await delay(4500);
      await connect(deviceToken);
      await until("waiting_background", 2);
      await client.close();
    }
    await writeFile(join(project, "release-1"), "");
    const deadline = Date.now() + 45000;
    while (!failure && round < 4 && Date.now() < deadline) await delay(100);
    if (failure) throw failure;
    assert.equal(round, 4, "second job must run without a client");
    await connect(deviceToken);
    await until("waiting_background", 4);
    await writeFile(join(project, "release-2"), "");
    await until("completed", 5);
  }
  // Process creation is earlier than handshake. A read in that window may
  // be unavailable, but must never reach a half-initialized RPC peer.
  async function history() {
    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        return await client.request("session/history", { sessionId });
      } catch (error) {
        if (!hostLoss || error.code !== "AGENT_UNAVAILABLE" || !error.retriable || Date.now() >= deadline) throw error;
        await delay(50);
      }
    }
  }
  const { items } = await history();
  if (failEvent) {
    assert.equal(items.filter(item => item.content.role === "user").length, 2);
    assert.match(JSON.stringify(items), /Durable answer/);
    assert.match(JSON.stringify(items), /Queue advanced/);
  } else {
    assert.equal(items.filter(item => item.content.role === "user").length, delegate ? 3 : 1);
    if (!revoke && !hostLoss) assert.match(JSON.stringify(items), delegate ? /Report delivered/ : /Both jobs finished/);
  }
} finally {
  mock.restoreAll();
  worker.resolve();
  await client?.close();
  await app?.stop();
  provider.closeAllConnections();
  provider.close();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
}
