import assert from "node:assert/strict";
import test from "node:test";
import { McpServerClient, describeMcpContent } from "../electron/main/plugin-mcp.ts";
import { deferred, startSessionServer } from "./helpers/mcp-session-server.mjs";

function createClient(t, fixture, options = {}) {
  const client = new McpServerClient({
    rootPath: process.cwd(),
    server: { id: "expired", transport: "http", url: fixture.url },
    values: {},
    connectTimeoutMs: 1_000,
    callTimeoutMs: 2_000,
    ...options,
  });
  t.after(() => client.close());
  return client;
}

const initializes = (fixture) => fixture.requests.filter(({ message }) => message.method === "initialize");
const toolCalls = (fixture) => fixture.requests.filter(({ message }) => message.method === "tools/call");

test("a session 404 recovers the same tool call with a fresh handshake and no duplicate execution", async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  assert.equal(describeMcpContent((await client.callTool("echo", { first: true })).content), '{"first":true}');
  fixture.expire();

  const result = await client.callTool("echo", { afterExpiry: true });

  assert.equal(describeMcpContent(result.content), '{"afterExpiry":true}');
  assert.equal(initializes(fixture).length, 2);
  assert.ok(initializes(fixture).every(({ headers }) => headers["mcp-session-id"] === undefined));
  assert.deepEqual(toolCalls(fixture).map(({ headers }) => headers["mcp-session-id"]), [
    "session-1", "session-1", "session-2",
  ]);
  assert.equal(fixture.executions.length, 2);
  assert.equal(client.isConnected(), true);
});


test("concurrent expired calls share a handshake, including a late old-session 404", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  fixture.expire();
  const bothSent = deferred();
  const releaseLate = deferred();
  let expiredCalls = 0;
  fixture.onRequest = async ({ message, headers }) => {
    if (message.method !== "tools/call" || headers["mcp-session-id"] !== "session-1") return false;
    if (++expiredCalls === 2) bothSent.resolve();
    await bothSent.promise;
    if (message.params.arguments.late) await releaseLate.promise;
    return false;
  };
  const first = client.callTool("echo", { first: true });
  const late = client.callTool("echo", { late: true });
  const outcomes = Promise.all([first, late]);
  await first;
  releaseLate.resolve();
  await outcomes;
  await client.ping();
  assert.equal(initializes(fixture).length, 2);
  assert.equal(fixture.executions.length, 2);
  assert.equal(toolCalls(fixture).length, 4);
  assert.equal(client.isConnected(), true);
});

test("an accepted call on the retiring connection finishes once without closing the new session", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  const accepted = deferred();
  const release = deferred();
  fixture.onRequest = async (request, res) => {
    if (request.message.method !== "tools/call" || !request.message.params.arguments.held) return false;
    fixture.executions.push(request);
    accepted.resolve();
    await release.promise;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id: request.message.id, result: { content: [{ type: "text", text: "accepted once" }] },
    }));
    return true;
  };
  const held = client.callTool("echo", { held: true });
  await accepted.promise;
  fixture.expire();
  await client.callTool("echo", { recovered: true });
  release.resolve();
  assert.equal(describeMcpContent((await held).content), "accepted once");
  await client.ping();
  assert.equal(initializes(fixture).length, 2);
  assert.equal(fixture.executions.length, 2);
  assert.equal(toolCalls(fixture).length, 3);
});

test("persistent session 404 is retried once and a later explicit call can recover", async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  fixture.rejectCalls = true;
  await assert.rejects(client.callTool("echo", {}), { code: "HTTP_ERROR", status: 404 });
  assert.equal(initializes(fixture).length, 2);
  assert.equal(toolCalls(fixture).length, 2);
  assert.equal(fixture.executions.length, 0);
  assert.equal(client.isConnected(), false);
  fixture.rejectCalls = false;
  await client.callTool("echo", {});
  assert.equal(initializes(fixture).length, 3);
  assert.equal(fixture.executions.length, 1);
});

test("a failed recovery handshake is bounded and the next explicit call can try again", async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  fixture.expire();
  fixture.initializeStatus = 503;
  await assert.rejects(client.callTool("echo", {}), { code: "HTTP_ERROR", status: 503 });
  assert.equal(initializes(fixture).length, 2);
  assert.equal(toolCalls(fixture).length, 1);
  assert.equal(client.isConnected(), false);
  fixture.initializeStatus = 200;
  await client.callTool("echo", {});
  assert.equal(initializes(fixture).length, 3);
  assert.equal(fixture.executions.length, 1);
});

test("recovery refuses a tool removed from the new catalog", async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  fixture.expire();
  fixture.tools = [{ name: "replacement" }];
  await assert.rejects(client.callTool("echo", {}), { code: "TOOL_NOT_FOUND" });
  assert.deepEqual(client.getTools().map(({ name }) => name), ["replacement"]);
  assert.equal(toolCalls(fixture).length, 1);
  assert.equal(fixture.executions.length, 0);
});

test("cancelling one recovery waiter preserves a concurrent caller's handshake", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  fixture.expire();
  const opening = deferred();
  const release = deferred();
  fixture.onRequest = async ({ message }) => {
    if (message.method !== "initialize") return false;
    opening.resolve();
    await release.promise;
    return false;
  };
  const controller = new AbortController();
  const cancelled = client.callTool("echo", { cancelled: true }, controller.signal);
  const peer = client.callTool("echo", { peer: true });
  const outcomes = Promise.allSettled([cancelled, peer]);
  await opening.promise;
  controller.abort();
  release.resolve();
  const [cancelledResult, peerResult] = await outcomes;
  assert.equal(cancelledResult.status, "rejected");
  assert.equal(cancelledResult.reason.code, "TOOL_ABORTED");
  assert.equal(peerResult.status, "fulfilled");
  assert.equal(initializes(fixture).length, 2);
  assert.deepEqual(fixture.executions.map(({ message }) => message.params.arguments), [{ peer: true }]);
});

test("closing during recovery prevents resurrection and stale cleanup cannot close a later connection", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  fixture.expire();
  const opening = deferred();
  const release = deferred();
  fixture.onRequest = async ({ message }) => {
    if (message.method !== "initialize" || initializes(fixture).length !== 2) return false;
    opening.resolve();
    await release.promise;
    return false;
  };
  const pending = client.callTool("echo", {});
  const rejected = assert.rejects(pending, { code: "UNAVAILABLE" });
  await opening.promise;
  const oldHandshake = client.connect();
  const oldRejected = assert.rejects(oldHandshake, { code: "UNAVAILABLE" });
  client.close();
  assert.equal(client.isConnected(), false);
  assert.deepEqual(client.getTools(), []);
  const fresh = client.connect();
  release.resolve();
  await Promise.all([rejected, oldRejected, fresh]);
  assert.equal(client.isConnected(), true);
  await client.callTool("echo", { fresh: true });
  assert.equal(initializes(fixture).length, 3);
  assert.equal(fixture.executions.length, 1);
});

test("the original call deadline also bounds waiting for session recovery", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture, { callTimeoutMs: 40 });
  await client.connect();
  fixture.expire();
  const opening = deferred();
  const release = deferred();
  fixture.onRequest = async ({ message }) => {
    if (message.method !== "initialize") return false;
    opening.resolve();
    await release.promise;
    return false;
  };
  const rejected = assert.rejects(client.callTool("echo", {}), { code: "TIMEOUT" });
  await opening.promise;
  await rejected;
  const handshake = client.connect();
  release.resolve();
  await handshake;
  assert.equal(toolCalls(fixture).length, 1);
  assert.equal(fixture.executions.length, 0);
});

test("session rejection during recovery discovery does not recurse into another handshake", async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  fixture.expire();
  fixture.onRequest = ({ message }, res) => {
    if (message.method !== "tools/list") return false;
    res.writeHead(404).end();
    return true;
  };
  await assert.rejects(client.callTool("echo", {}), { code: "HTTP_ERROR", status: 404 });
  assert.equal(initializes(fixture).length, 2);
  assert.equal(toolCalls(fixture).length, 1);
  assert.equal(client.isConnected(), false);
});

for (const status of [401, 500, 503]) {
  test(`HTTP ${status} is not replayed or treated as session expiry`, async (t) => {
    const fixture = await startSessionServer(t);
    const client = createClient(t, fixture);
    await client.connect();
    fixture.callStatus = status;
    await assert.rejects(client.callTool("echo", {}), { code: "HTTP_ERROR", status });
    assert.equal(initializes(fixture).length, 1);
    assert.equal(toolCalls(fixture).length, 1);
  });
}

test("a stateless server's 404 does not trigger recovery", async (t) => {
  const fixture = await startSessionServer(t);
  fixture.issueSessionIds = false;
  const client = createClient(t, fixture);
  await client.connect();
  fixture.callStatus = 404;
  await assert.rejects(client.callTool("echo", {}), { code: "HTTP_ERROR", status: 404 });
  assert.equal(initializes(fixture).length, 1);
  assert.equal(toolCalls(fixture).length, 1);
});

for (const kind of ["rpc", "tool", "network", "timeout"]) {
  test(`a ${kind} failure after dispatch is never replayed`, async (t) => {
    const fixture = await startSessionServer(t);
    const client = createClient(t, fixture, { callTimeoutMs: kind === "timeout" ? 40 : 2_000 });
    await client.connect();
    fixture.onRequest = (request, res) => {
      if (request.message.method !== "tools/call") return false;
      fixture.executions.push(request);
      if (kind === "timeout") return true;
      if (kind === "network") { res.destroy(); return true; }
      const body = kind === "rpc"
        ? { error: { code: -32000, message: "execution failed" } }
        : { result: { isError: true, content: [{ type: "text", text: "execution failed" }] } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id: request.message.id, ...body,
      }));
      return true;
    };
    await assert.rejects(client.callTool("echo", {}), (error) => {
      if (kind === "rpc") assert.equal(error.code, "MCP_ERROR");
      if (kind === "tool") assert.equal(error.code, "TOOL_FAILED");
      if (kind === "timeout") assert.equal(error.code, "TIMEOUT");
      return true;
    });
    assert.equal(initializes(fixture).length, 1);
    assert.equal(fixture.executions.length, 1);
    assert.equal(toolCalls(fixture).length, 1);
  });
}

test("a redirected 404 without a forwarded session id is an ordinary HTTP error", async (t) => {
  const requests = [];
  const client = createClient(t, { url: "http://first.example.test/mcp" }, {
    fetchImpl: async (url, options) => {
      const message = JSON.parse(options.body);
      requests.push({ url, message, headers: options.headers });
      if (message.method === "tools/call") {
        return url.startsWith("http://first.")
          ? new Response(null, { status: 302, headers: { location: "http://second.example.test/mcp" } })
          : new Response(null, { status: 404 });
      }
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(JSON.stringify({
        jsonrpc: "2.0", id: message.id,
        result: message.method === "tools/list" ? { tools: [{ name: "echo" }] } : {},
      }), { headers: { "content-type": "application/json", "mcp-session-id": "session-one" } });
    },
  });
  await client.connect();
  await assert.rejects(client.callTool("echo", {}), { code: "HTTP_ERROR", status: 404 });
  assert.equal(requests.filter(({ message }) => message.method === "initialize").length, 1);
  assert.equal(requests.at(-1).headers["mcp-session-id"], undefined);
});


test("a call arriving during recovery validates the fresh catalog before dispatch", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const client = createClient(t, fixture);
  await client.connect();
  fixture.expire();
  fixture.tools = [{ name: "replacement" }];
  const opening = deferred();
  const release = deferred();
  fixture.onRequest = async ({ message }) => {
    if (message.method !== "initialize") return false;
    opening.resolve();
    await release.promise;
    return false;
  };
  const first = client.callTool("echo", { first: true });
  await opening.promise;
  const joining = client.callTool("echo", { joining: true });
  const results = Promise.allSettled([first, joining]);
  release.resolve();
  for (const result of await results) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason.code, "TOOL_NOT_FOUND");
  }
  assert.equal(fixture.executions.length, 0);
  assert.equal(toolCalls(fixture).length, 1);
});
