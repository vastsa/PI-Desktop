import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpServerClient, describeMcpContent } from "../electron/main/plugin-mcp.ts";

/**
 * An MCP server that only speaks the 2024-11-05 HTTP+SSE transport (issue
 * #2528): `GET <url>` opens the event stream and announces a message endpoint;
 * `POST <url>` is not routed, so a streamable-HTTP client gets 405.
 */
async function startLegacySseServer(t, { postStatus = 405, endpoint = "/messages?session=abc", holdEndpoint = false } = {}) {
  const posts = [];
  const streams = new Set();
  // Explicit server-side signals: the tests gate their phases on these
  // instead of polling turn counts and sleeping on fixed delays, so every
  // phase boundary stays deterministic however slow the machine is.
  let announceEndpoint = () => {};
  let signalStreamOpened = () => {};
  let signalStreamClosed = () => {};
  const streamOpened = new Promise((resolve) => { signalStreamOpened = resolve; });
  const streamClosed = new Promise((resolve) => { signalStreamClosed = resolve; });
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === "/mcp" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      // A client that aborts mid-announce must not crash the test server.
      res.on("error", () => {});
      res.write(`: connected\n\n`);
      announceEndpoint = () => res.write(`event: endpoint\ndata: ${endpoint}\n\n`);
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
        const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`;
        for (const entry of streams) entry.res.write(payload);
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
        // Keep-alive sockets would hold server.close() open for seconds.
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, posts, streams, streamOpened, streamClosed, announceEndpoint };
}

function client(url, values = {}) {
  return new McpServerClient({
    rootPath: mkdtempSync(join(tmpdir(), "pi-mcp-sse-")),
    server: { id: "legacy", transport: "http", url },
    values,
    connectTimeoutMs: 5_000,
    callTimeoutMs: 5_000,
  });
}

for (const status of [405, 404, 400]) {
  test(`an http server that answers POST with ${status} falls back to the legacy SSE transport`, async (t) => {
    const { url, posts } = await startLegacySseServer(t, { postStatus: status });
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

test("closing a legacy SSE client ends its event stream", async (t) => {
  const { url, streams } = await startLegacySseServer(t);
  const mcp = client(url);
  await mcp.connect();
  assert.equal(streams.size, 1);
  mcp.close();
  for (let i = 0; i < 50 && streams.size > 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(streams.size, 0);
});

test("closing during the fallback endpoint wait tears the legacy stream down (#2530)", async (t) => {
  // The endpoint event is withheld until after close(), so the close lands
  // squarely in the endpoint-wait phase; without the pending-transport
  // shutdown the fallback would activate on the late announce, send
  // initialize, and leave the event stream open with no owner.
  const { url, posts, streamOpened, streamClosed, announceEndpoint } = await startLegacySseServer(t, { holdEndpoint: true });
  const mcp = client(url);
  const connecting = mcp.connect().then(
    () => "resolved",
    (error) => `rejected:${error.code ?? error.message}`,
  );
  await streamOpened;
  mcp.close();
  const outcome = await connecting;
  assert.equal(outcome, "rejected:UNAVAILABLE");
  await streamClosed;
  // The announce lands after the close and teardown: no initialize may
  // reach the server. A few turn drains make the negative observable
  // without sleeping on a wall-clock delay.
  announceEndpoint();
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(posts.length, 0);
});

test("closing during the endpoint wait aborts the pending stream before the handshake timeout", async (t) => {
  // Old main left the withheld endpoint wait to its own timeout before the
  // stream closed; the landed close() aborts it immediately. A 10s handshake
  // timeout makes the distinction observable: the server must see the stream
  // end well inside that bound.
  const { url, streamOpened, streamClosed, announceEndpoint } = await startLegacySseServer(t, { holdEndpoint: true });
  const mcp = new McpServerClient({
    rootPath: mkdtempSync(join(tmpdir(), "pi-mcp-sse-")),
    server: { id: "legacy", transport: "http", url },
    values: {},
    connectTimeoutMs: 10_000,
    callTimeoutMs: 10_000,
  });
  t.after(() => mcp.close());
  const connecting = mcp.connect().then(
    () => "resolved",
    (error) => `rejected:${error.code ?? error.message}`,
  );
  await streamOpened;
  const closedAt = Date.now();
  mcp.close();
  const outcome = await connecting;
  assert.equal(outcome, "rejected:UNAVAILABLE");
  const closed = await Promise.race([
    streamClosed.then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 2_000)),
  ]);
  assert.equal(closed, "closed", "close() must abort the pending stream, not wait for the handshake timeout");
  assert.ok(Date.now() - closedAt < 2_000, `the stream closed after ${Date.now() - closedAt}ms`);
  // The late announce still must not start any legacy traffic.
  announceEndpoint();
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
});

test("a 405 whose body settles after close() starts no legacy traffic", async (t) => {
  // Adjacent interleaving from the close path: the streamable initialize
  // POST's body cancel is still in flight when close() lands. When it
  // finally settles, the wrapper must not allocate or connect the fallback
  // — the observed request sequence stays POST, never POST,GET.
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
    rootPath: mkdtempSync(join(tmpdir(), "pi-mcp-sse-")),
    server: { id: "legacy", transport: "http", url: "http://127.0.0.1:9/mcp" },
    values: {},
    fetchImpl,
    connectTimeoutMs: 5_000,
  });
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
