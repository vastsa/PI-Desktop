/** A real `aiuo-host` on this machine's network address, reached by Desktop's own pairing and connection code. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import { resolveHostBinary } from "../../../scripts/e2e/host.mjs";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { createBackendRouter } = await import("../electron/main/remote/backend-router.ts");
const { createRemoteHostsBoot } = await import("../electron/main/bootstrap/remote-hosts.ts");
const { pairDirectHost } = await import("../electron/main/remote/direct-pairing.ts");
const { RacpClient, base64urlnopad, generateNoiseKeyPair, noiseTransport, parsePairingUri } = await import("@pi-desktop/racp-client");

const root = join(here, "../../..");
const cli = join(root, "apps/aiuo-host/dist/cli.js");
const clientInfo = { name: "desktop-e2e", version: "1" };
const address = Object.values(networkInterfaces()).flat().find((entry) => entry && !entry.internal && entry.family === "IPv4")?.address;

async function startMockLlm(expectedOpenAiSecret, expectedAnthropicSecret) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    requests.push({ method: req.method, path: parsedUrl.pathname, headers: req.headers, body: rawBody });

    if (req.method === "GET" && parsedUrl.pathname === "/v1/models") {
      if (req.headers.authorization !== `Bearer ${expectedOpenAiSecret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "steady", context_window: 131_072 }, { id: "swift" }] }));
      return;
    }
    if (req.method === "POST" && parsedUrl.pathname === "/v1/chat/completions") {
      if (req.headers.authorization !== `Bearer ${expectedOpenAiSecret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key" } }));
        return;
      }
      const body = JSON.parse(rawBody);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const hasToolResult = messages.some((m) => m.role === "tool");
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const promptText = typeof lastUser?.content === "string"
        ? lastUser.content
        : Array.isArray(lastUser?.content) ? lastUser.content.map((part) => part.text || "").join("") : "";
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const sendSse = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      if (!hasToolResult && promptText.includes("READ_README")) {
        sendSse({
          id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: body.model,
          choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_read_1", type: "function", function: { name: "Read", arguments: JSON.stringify({ path: "README.md" }) } }] }, finish_reason: null }],
        });
        sendSse({
          id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      } else {
        const reply = hasToolResult ? `Read complete using ${body.model}` : `OpenAI reply via ${body.model}`;
        sendSse({
          id: "chatcmpl-2", object: "chat.completion.chunk", created: 1, model: body.model,
          choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
        });
        sendSse({
          id: "chatcmpl-2", object: "chat.completion.chunk", created: 1, model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        });
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.method === "GET" && parsedUrl.pathname === "/ant/v1/models") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not implemented" } }));
      return;
    }
    if (req.method === "OPTIONS" && parsedUrl.pathname === "/ant/v1/messages") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && parsedUrl.pathname === "/ant/v1/messages") {
      if (req.headers["x-api-key"] !== expectedAnthropicSecret) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad anthropic key" } }));
        return;
      }
      const body = JSON.parse(rawBody);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const writeEvent = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      writeEvent("message_start", {
        type: "message_start",
        message: { id: "msg_1", type: "message", role: "assistant", content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } },
      });
      writeEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      writeEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `Anthropic reply via ${body.model}` } });
      writeEvent("content_block_stop", { type: "content_block_stop", index: 0 });
      writeEvent("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } });
      writeEvent("message_stop", { type: "message_stop" });
      res.end();
      return;
    }
    if (req.method === "GET" && parsedUrl.pathname === "/local/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "local-llama" }] }));
      return;
    }
    if (req.method === "POST" && parsedUrl.pathname === "/local/v1/chat/completions") {
      if (req.headers.authorization) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unexpected authorization header" } }));
        return;
      }
      const body = JSON.parse(rawBody);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ id: "local-1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: `Local reply via ${body.model}` }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "local-1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `unexpected ${req.method} ${parsedUrl.pathname}` } }));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolveClose) => {
      server.closeAllConnections?.();
      server.close(resolveClose);
    }),
  };
}

async function waitForTurn(events, turnId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const terminal = events.find(
      (ev) =>
        (ev.turnId === turnId || ev.payload?.turn?.id === turnId || ev.payload?.turnId === turnId) &&
        (ev.kind === "turn.completed" || ev.kind === "turn.failed" || ev.kind === "turn.interrupted"),
    );
    if (terminal) return terminal;
    await new Promise((resolveWait) => setTimeout(resolveWait, 40));
  }
  throw new Error(`turn ${turnId} did not settle (events: ${JSON.stringify(events.map((e) => ({ kind: e.kind, turnId: e.turnId, payload: e.payload })))})`);
}

async function startHost(dataDir, port = 0) {
  const child = spawn(process.execPath, [cli, "--data-dir", dataDir, "--host", address, "--port", String(port), "--host-core", resolveHostBinary(),
    "--sidecar", join(root, "packages/agent-runtime/dist-bundle/sidecar.js"), "--browse-root", dataDir, "--log-level", "error"],
  { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, HOME: dataDir, USERPROFILE: dataDir } });
  let output = "";
  const info = await new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`aiuo-host exited with ${code}: ${output}`)));
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const line = output.split("\n").find((entry) => entry.startsWith("AIUO_HOST_READY ") && entry.endsWith("}"));
      if (line) resolve(JSON.parse(line.slice("AIUO_HOST_READY ".length)));
    });
  });
  return { port: info.port, hostId: info.hostId, async stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(force);
    assert.equal(child.signalCode, null, "aiuo-host did not stop by itself");
  } };
}

test("Desktop reaches an aiuo-host over the network without SSH", { timeout: 120_000, skip: !address || process.platform === "win32" }, async (t) => {
  // Short on purpose: the Host's admin socket path has a system limit.
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "pi-direct-")));
  const desktopDir = join(dataDir, "desktop");
  const project = join(dataDir, "project");
  await mkdir(desktopDir);
  await mkdir(project);
  await writeFile(join(project, "README.md"), "# remote project\n");
  const secret = "sk-direct-e2e-9f27";
  const anthropicSecret = "sk-ant-direct-e2e-4c11";
  const mockLlm = await startMockLlm(secret, anthropicSecret);
  t.after(() => mockLlm.close());
  let host = await startHost(dataDir);
  const boots = [];
  t.after(async () => {
    for (const boot of boots) await boot.closeAll();
    await host.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  const openDesktop = () => {
    const boot = createRemoteHostsBoot({
      dataDir: desktopDir, clientInfo, router: createBackendRouter(), emit: () => {}, getLocalHost: () => null, log: () => {},
      encryption: { isAvailable: () => true, encryptString: (text) => Buffer.from(text), decryptString: (bytes) => bytes.toString() },
    });
    boots.push(boot);
    return boot;
  };

  // The command an owner runs on the remote machine.
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "pair", "--data-dir", dataDir], { env: { ...process.env, HOME: dataDir } });
  const code = parsePairingUri(stdout.trim());
  assert.deepEqual([code.endpoints, code.hostId], [[`ws://${address}:${host.port}/v1/racp/ws`], host.hostId]);
  assert.equal((await stat(join(dataDir, "aiuo-host/host-key.json"))).mode & 0o077, 0);

  const record = await pairDirectHost(code, { label: "Build box", clientInfo });
  await assert.rejects(pairDirectHost(code, { label: "Again", clientInfo }), { code: "REMOTE_AUTH_FAILED" }, "a code works once");
  const desktop = openDesktop();
  const summary = await desktop.addHost({ ...record, hostKey: "box" });
  assert.deepEqual([summary.connected, summary.transport], [true, "direct"]);

  // Real work through the channel: register a project, open a session, read a file, upload past one record.
  const connect = async (overrides = {}) => {
    const { hostId, hostPublicKey } = record.metadata.noise;
    const events = [];
    const client = new RacpClient({
      transport: noiseTransport({ url: record.url, hostId, hostPublicKey, token: record.deviceToken, WebSocket, ...overrides }),
      client: clientInfo,
      onEvent: (event) => events.push(event),
    });
    t.after(() => client.close());
    await client.connect();
    client.receivedEvents = events;
    return client;
  };
  const client = await connect();
  const { project: registered } = await client.call("project/register", { path: project });
  const { session } = await client.call("session/create", { title: "Direct", projectId: registered.id });
  assert.match((await client.call("workspace/read", { sessionId: session.id, path: "README.md" })).content, /remote project/);
  await assert.rejects(client.call("turn/start", { sessionId: session.id, input: { text: "x".repeat(150_000) }, context: { requestId: "r" } }), { code: "MODEL_NOT_CONFIGURED" });

  // The views and settings a phone needs, without what a headless Host cannot do.
  const { operations } = client.initialized;
  for (const name of [
    "session/catalog", "session/selectModel", "provider/create", "provider/listModels", "provider/testConnection",
    "provider/lookupModel", "provider/setModelContextPercent", "projectGroup/create", "skill/create", "device/setRoles",
  ]) assert.ok(operations.includes(name), name);
  for (const name of ["browser/getFrame", "plugin/list", "mcp/list", "goal/start", "voice/liveStatus", "setting/set"]) assert.ok(!operations.includes(name), name);
  const [projectView] = (await client.call("project/catalog", {})).items;
  const inProject = async (more = {}) => (await client.call("session/catalog", { projectId: projectView.id, ...more })).items;
  assert.deepEqual((await inProject()).map(({ id, title }) => [id, title]), [[session.id, "Direct"]]);
  await client.call("session/organize", { sessionId: session.id, revision: (await inProject())[0].revision, name: "Renamed" });
  await client.call("session/organize", { sessionId: session.id, revision: (await inProject())[0].revision, pinned: true });
  assert.deepEqual((await inProject()).map(({ title, pinned }) => [title, pinned]), [["Renamed", true]]);

  // Discover models on an unsaved pasted operation URL, save, test connection, and run a real turn with tool use on a catalog-created session.
  const draftModels = await client.call("provider/listModels", { baseUrl: `${mockLlm.baseUrl}/v1/chat/completions`, apiKey: secret });
  assert.equal(draftModels.source, "remote");
  assert.equal(draftModels.effectiveBaseUrl, `${mockLlm.baseUrl}/v1`);
  assert.deepEqual(draftModels.models.map(({ modelId }) => modelId).sort(), ["steady", "swift"]);

  const { provider } = await client.call("provider/create", {
    name: "Local OpenAI", authKind: "api_key", baseUrl: `${mockLlm.baseUrl}/v1/chat/completions`, secretValue: secret,
    models: [{ id: "steady" }, { id: "swift" }],
  });
  assert.deepEqual(await client.call("provider/testConnection", { id: provider.id }), { ok: true, network: "ok", status: 200 });
  const savedModels = await client.call("provider/listModels", { providerId: provider.id });
  assert.equal(savedModels.source, "remote");
  const cachedModels = await client.call("provider/listModels", { providerId: provider.id, source: "cache" });
  assert.equal(cachedModels.source, "cache");
  assert.equal((await client.call("provider/lookupModel", { providerId: provider.id, modelId: "steady" })).info?.contextWindow, 131_072);
  await client.call("provider/setModelContextPercent", { providerId: provider.id, modelId: "steady", percent: 50 });

  // Creating a session using a `project/catalog` group id works and immediately runs turns with the auto-default model.
  const { session: catalogSession } = await client.call("session/create", { title: "Catalog Chat", projectId: projectView.id, permissionMode: "auto" });
  await client.call("session/attach", { sessionId: catalogSession.id, includeSnapshot: true });
  await client.call("events/subscribe", { scope: "session", sessionId: catalogSession.id });
  const defaultTurn = await client.call("turn/start", {
    sessionId: catalogSession.id, input: { text: "Please READ_README" }, context: { requestId: "req-default-turn" },
  });
  const defaultEnded = await waitForTurn(client.receivedEvents, defaultTurn.turn.id);
  assert.equal(defaultEnded.kind, "turn.completed");
  const defaultConv = await client.call("session/conversation", { sessionId: catalogSession.id });
  assert.ok(defaultConv.messages.items.some((m) => m.role === "assistant" && m.text.includes("Read complete using steady")));

  // Model switching returns typed CONFLICT on stale revision and succeeds on fresh revision.
  const models = await client.call("session/models", { sessionId: session.id });
  assert.deepEqual(models.items.map(({ modelId }) => modelId).sort(), ["steady", "swift"]);
  await assert.rejects(
    client.call("session/selectModel", { sessionId: session.id, providerId: provider.id, modelId: "swift", revision: "AAAAAAAAAAAA" }),
    { code: "CONFLICT" },
  );
  await client.call("session/selectModel", { sessionId: session.id, providerId: provider.id, modelId: "swift", revision: models.revision });
  const conversation = await client.call("session/conversation", { sessionId: session.id });
  assert.equal(conversation.modelLabel, "swift");

  // Anthropic provider with pasted /v1/messages URL and omitted apiStyle tests via OPTIONS fallback and runs Anthropic Messages turns.
  const { provider: antProvider } = await client.call("provider/create", {
    name: "Anthropic Proxy", vendorKey: "anthropic", authKind: "api_key",
    baseUrl: `${mockLlm.baseUrl}/ant/v1/messages`, secretValue: anthropicSecret, models: [{ id: "claude-mock" }],
  });
  assert.deepEqual(await client.call("provider/testConnection", { id: antProvider.id }), { ok: true, network: "ok", status: 204 });
  const antCatalog = await client.call("session/models", { sessionId: catalogSession.id });
  await client.call("session/selectModel", { sessionId: catalogSession.id, providerId: antProvider.id, modelId: "claude-mock", revision: antCatalog.revision });
  const antTurn = await client.call("turn/start", {
    sessionId: catalogSession.id, input: { text: "Hello Claude" }, context: { requestId: "req-ant-turn" },
  });
  assert.equal((await waitForTurn(client.receivedEvents, antTurn.turn.id)).kind, "turn.completed");
  const antConv = await client.call("session/conversation", { sessionId: catalogSession.id });
  assert.ok(antConv.messages.items.some((m) => m.role === "assistant" && m.text.includes("Anthropic reply via claude-mock")));

  // Local no-auth provider runs without sending any Authorization header.
  const { provider: localProvider } = await client.call("provider/create", {
    name: "Local NoAuth", authKind: "none", baseUrl: `${mockLlm.baseUrl}/local/v1`, models: [{ id: "local-llama" }],
  });
  assert.deepEqual(await client.call("provider/testConnection", { id: localProvider.id }), { ok: true, network: "ok", status: 200 });
  const localCatalog = await client.call("session/models", { sessionId: catalogSession.id });
  await client.call("session/selectModel", { sessionId: catalogSession.id, providerId: localProvider.id, modelId: "local-llama", revision: localCatalog.revision });
  const localTurn = await client.call("turn/start", {
    sessionId: catalogSession.id, input: { text: "Hello Local" }, context: { requestId: "req-local-turn" },
  });
  assert.equal((await waitForTurn(client.receivedEvents, localTurn.turn.id)).kind, "turn.completed");
  const localConv = await client.call("session/conversation", { sessionId: catalogSession.id });
  assert.ok(localConv.messages.items.some((m) => m.role === "assistant" && m.text.includes("Local reply via local-llama")));

  await client.call("skill/create", { skill: { name: "Greeting", description: "Says hello", body: "Say hello." } });
  const skills = await client.call("skill/list", {});
  assert.ok(skills.skills.some(({ name }) => name === "Greeting"));
  assert.doesNotMatch(
    JSON.stringify([provider, antProvider, localProvider, models, conversation, defaultConv, antConv, localConv, await client.call("provider/list", {})]),
    new RegExp(`${secret}|${anthropicSecret}`),
  );

  // Nothing but the encrypted channel answers on this address.
  const plain = new WebSocket(record.url, ["pi-racp.v1.jsonrpc"], { headers: { Authorization: `Bearer ${record.deviceToken}` } });
  plain.on("error", () => {});
  assert.equal((await once(plain, "unexpected-response"))[1].statusCode, 403);
  await assert.rejects(connect({ hostPublicKey: base64urlnopad.encode(generateNoiseKeyPair().publicKey) }), { retriable: false });

  // Both sides restart: the Host keeps its key and Desktop its pairing.
  const key = await readFile(join(dataDir, "aiuo-host/host-key.json"), "utf8");
  await client.close();
  await desktop.closeAll();
  await host.stop();
  host = await startHost(dataDir, host.port);
  assert.equal(await readFile(join(dataDir, "aiuo-host/host-key.json"), "utf8"), key);
  const reopened = openDesktop();
  await reopened.open();
  const deadline = Date.now() + 20_000;
  while (!(await reopened.list())[0]?.connected) {
    assert.ok(Date.now() < deadline, "Desktop did not reconnect");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const again = await connect();
  assert.ok((await again.call("session/list", {})).sessions.some(({ id }) => id === session.id));

  assert.deepEqual(
    (await again.call("session/catalog", {})).items.filter(({ id }) => id === session.id).map(({ title, pinned }) => [title, pinned]),
    [["Renamed", true]],
    "names and pins survive a restart",
  );

  // A lowered device returns with less; a removed one is refused for good.
  const { principal } = again.initialized;
  const issued = await promisify(execFile)(process.execPath, [cli, "pair", "--data-dir", dataDir], { env: { ...process.env, HOME: dataDir } });
  const second = await pairDirectHost(parsePairingUri(issued.stdout.trim()), { label: "Phone", clientInfo });
  const devices = (await again.call("device/list", {})).devices;
  assert.deepEqual(devices.map(({ label, current }) => [label, current]).sort(), [["Build box", true], ["Phone", false]]);
  await again.call("device/setRoles", { deviceId: devices.find(({ label }) => label === "Phone").id, roles: ["viewer"] });
  const phone = await connect({ token: second.deviceToken });
  await phone.call("session/catalog", {});
  await assert.rejects(phone.call("provider/list", {}), { code: "FORBIDDEN" });
  await again.call("session/revoke", { deviceId: principal.subject });
  await assert.rejects(connect(), { code: "REMOTE_AUTH_FAILED" });
});
