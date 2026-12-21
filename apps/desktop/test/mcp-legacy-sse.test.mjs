import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { tmpdir } from "node:os";

import { McpServerClient, describeMcpContent } from "../electron/main/plugin-mcp.ts";
import { UserMcpRuntime } from "../electron/main/user-mcp.ts";

/**
 * An MCP server that only speaks the 2024-11-05 HTTP+SSE transport (issue
 * #2528): `GET <url>` opens the event stream and announces a message endpoint;
 * `POST <url>` is not routed, so a streamable-HTTP client gets 405.
 */
async function startLegacySseServer(t, { postStatus = 405, eol = "\n", endpoint = "/messages?session=abc", callReply, holdEndpoint = false } = {}) {
  const posts = [];
  const streams = new Set();
  let announceEndpoint = () => {};
  let signalStreamOpened = () => {};
  let signalStreamClosed = () => {};
  const streamOpened = new Promise((resolve) => { signalStreamOpened = resolve; });
  const streamClosed = new Promise((resolve) => { signalStreamClosed = resolve; });
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === "/mcp" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.on("error", () => {});
      res.write(": connected\n\n".replaceAll("\n", eol));
      announceEndpoint = () => res.write(`event: endpoint\ndata: ${endpoint}\n\n`.replaceAll("\n", eol));
      if (!holdEndpoint) announceEndpoint();
      streams.add({ req, res });
      signalStreamOpened();
      req.on("close", () => {
        for (const entry of streams) if (entry.res === res) streams.delete(entry);
        signalStreamClosed();
      });
      return;
    }
    if (path === "/mcp") {
      res.writeHead(postStatus, { allow: "GET" }).end("Method Not Allowed");
      return;
    }
    if (path === "/messages" && req.method === "POST") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        posts.push({ url: req.url, headers: req.headers, message });
        res.writeHead(202).end("Accepted");
        if (message.id === undefined) return;
        let result = {};
        if (message.method === "initialize") {
          result = { protocolVersion: "2024-11-05", capabilities: {} };
        } else if (message.method === "tools/list") {
          result = { tools: [{ name: "echo" }] };
        } else if (message.method === "tools/call") {
          result = { content: [{ type: "text", text: `echo:${req.headers.authorization}` }] };
        }
        const reply = message.method === "tools/call" && callReply !== undefined
          ? callReply : JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
        const payload = `event: message\ndata: ${reply}\n\n`;
        for (const entry of streams) entry.res.write(payload.replaceAll("\n", eol));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        for (const entry of streams) entry.res.destroy();
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    posts,
    streams,
    streamOpened,
    streamClosed,
    announceEndpoint,
  };
}

function client(url, values = {}, options = {}) {
  return new McpServerClient({
    rootPath: tmpdir(),
    server: { id: "legacy", transport: "http", url },
    values,
    connectTimeoutMs: 5_000,
    callTimeoutMs: 5_000,
    ...options,
  });
}

async function settlesWithin(promise, timeoutMs, message) {
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

for (const status of [405, 404, 400]) {
  test(`an http server that answers POST with ${status} falls back to the legacy SSE transport`, async (t) => {
    const { url, posts } = await startLegacySseServer(t, { postStatus: status, eol: status === 400 ? "\r" : status === 404 ? "\r\n" : "\n" });
    const mcp = client(url, { authorization: "Bearer secret" });
    t.after(() => mcp.close());

    const tools = await mcp.connect();
    assert.deepEqual(tools.map((tool) => tool.name), ["echo"]);
    const result = await mcp.callTool("echo", {});
    assert.equal(describeMcpContent(result.content), "echo:Bearer secret");
    assert.deepEqual(
      posts.map((entry) => entry.message.method),
      ["initialize", "notifications/initialized", "tools/list", "tools/call"],
    );
    assert.ok(posts.every((entry) => entry.url === "/messages?session=abc"));
  });
}

test("closing a legacy SSE client ends its event stream", { timeout: 5_000 }, async (t) => {
  const { url, streams } = await startLegacySseServer(t);
  const mcp = client(url);
  await mcp.connect();
  assert.equal(streams.size, 1);
  const closed = new Promise((resolve) => [...streams][0].req.once("close", resolve));
  mcp.close();
  await closed;
  assert.equal(streams.size, 0);
});

for (const callReply of ["invalid sensitive response", "null"]) {
  test(`invalid legacy SSE reply (${callReply === "null" ? "non-object" : "malformed JSON"}) fails the pending call`, async (t) => {
    const { url } = await startLegacySseServer(t, { callReply });
    const mcp = client(url);
    t.after(() => mcp.close());
    await mcp.connect();
    await assert.rejects(mcp.callTool("echo", {}), { message: "mcp sse server sent an invalid JSON-RPC message" });
    assert.equal(mcp.isConnected(), false);
  });
}

test("closing during the fallback endpoint wait tears the legacy stream down", async (t) => {
  const { url, posts, streamOpened, streamClosed, announceEndpoint } =
    await startLegacySseServer(t, { holdEndpoint: true });
  const mcp = client(url);
  const connecting = mcp.connect().then(
    () => "resolved",
    (error) => `rejected:${error.code ?? error.message}`,
  );
  await streamOpened;
  mcp.close();
  const outcome = await connecting;
  assert.equal(outcome, "rejected:UNAVAILABLE");
  await settlesWithin(
    streamClosed,
    200,
    "the pending legacy stream stayed open until the handshake timeout",
  );
  announceEndpoint();
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(posts.length, 0);
});

test("a 405 whose body settles after close starts no legacy traffic", async (t) => {
  const methods = [];
  let releaseCancel = () => {};
  const cancelSettled = new Promise((resolve) => { releaseCancel = resolve; });
  const fetchImpl = async (_url, init) => {
    methods.push(init?.method ?? "GET");
    return {
      ok: false,
      status: 405,
      body: { cancel: () => cancelSettled },
    };
  };
  const mcp = new McpServerClient({
    rootPath: tmpdir(),
    server: { id: "legacy", transport: "http", url: "http://127.0.0.1:9/mcp" },
    values: {},
    fetchImpl,
    connectTimeoutMs: 5_000,
  });
  t.after(() => mcp.close());
  const connecting = mcp.connect().then(
    () => "resolved",
    (error) => `rejected:${error.code ?? error.message}`,
  );
  for (let i = 0; i < 50 && methods.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(methods, ["POST"]);
  mcp.close();
  const outcome = await connecting;
  assert.equal(outcome, "rejected:UNAVAILABLE");
  releaseCancel();
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(methods, ["POST"]);
});

test("disabling a legacy SSE server before its endpoint arrives leaves no live connection", async (t) => {
  const { url, posts, streamOpened, streamClosed, announceEndpoint } =
    await startLegacySseServer(t, { holdEndpoint: true });
  const runtime = new UserMcpRuntime({
    createClient: (config) => new McpServerClient(config),
    connectTimeoutMs: 5_000,
  });
  t.after(() => runtime.disposeAll());
  runtime.setRecords([
    {
      id: "legacy",
      label: "Legacy SSE",
      transport: "http",
      url,
      enabled: true,
      scope: { mode: "global", projects: [] },
    },
  ], "/repo");

  const connecting = runtime.toolsForProject("/repo");
  await streamOpened;
  runtime.setRecords([], "/repo");
  assert.deepEqual(await connecting, []);
  await settlesWithin(
    streamClosed,
    200,
    "disabling the server left its pending legacy stream open",
  );
  announceEndpoint();
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(posts.length, 0);
  assert.equal(runtime.hasTool("mcp_legacy_echo"), false);
});

test("a legacy SSE endpoint on another origin is refused", async (t) => {
  const { url, posts } = await startLegacySseServer(t, { endpoint: "http://evil.example.test/messages" });
  const mcp = client(url, { authorization: "Bearer secret" });
  t.after(() => mcp.close());
  await assert.rejects(mcp.connect(), (error) => {
    assert.equal(error.code, "INVALID_RESPONSE");
    return true;
  });
  assert.equal(posts.length, 0);
});

test("an authorization failure does not fall back to SSE", async (t) => {
  const { url, posts } = await startLegacySseServer(t, { postStatus: 401 });
  const mcp = client(url);
  t.after(() => mcp.close());
  await assert.rejects(mcp.connect(), (error) => {
    assert.equal(error.code, "HTTP_ERROR");
    assert.match(error.message, /401/);
    return true;
  });
  assert.equal(posts.length, 0);
});

test("a server that rejects both transports keeps the original HTTP error", async (t) => {
  const server = createServer((req, res) => res.writeHead(405).end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const mcp = client(`http://127.0.0.1:${server.address().port}/mcp`);
  t.after(() => mcp.close());
  await assert.rejects(mcp.connect(), (error) => {
    assert.equal(error.code, "HTTP_ERROR");
    assert.match(error.message, /405/);
    return true;
  });
});

for (const status of [401, 403]) {
  test(`legacy stream HTTP ${status} preserves the authentication response`, async (t) => {
    const methods = [];
    const mcp = client("http://localhost/mcp", {}, { fetchImpl: async (_url, { method }) => {
      methods.push(method);
      return new Response(null, { status: method === "POST" ? 405 : status });
    } });
    t.after(() => mcp.close());
    await assert.rejects(mcp.connect(), { status });
    assert.deepEqual(methods, ["POST", "GET"]);
  });
}

test("closing a pending fallback cancels the stream before it receives an endpoint", async () => {
  const started = Promise.withResolvers();
  const mcp = client("http://localhost/mcp", {}, { fetchImpl: async (_url, { method, signal }) => {
    if (method === "POST") return new Response(null, { status: 405 });
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  const pending = mcp.connect();
  const stream = await started.promise;
  mcp.close();
  assert.equal(stream.aborted, true);
  await assert.rejects(pending, /closed/);
});
