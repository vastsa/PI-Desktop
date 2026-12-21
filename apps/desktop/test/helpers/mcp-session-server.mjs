import { createServer } from "node:http";

export function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

/** A real loopback MCP endpoint with explicitly controlled session lifetime. */
export async function startSessionServer(t) {
  let nextSession = 0;
  const sessions = new Set();
  const fixture = {
    requests: [],
    executions: [],
    tools: [{ name: "echo" }],
    issueSessionIds: true,
    initializeStatus: 200,
    callStatus: 200,
    rejectCalls: false,
    onRequest: undefined,
    expire: () => sessions.clear(),
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      void handle().catch((error) => {
        res.writeHead(500).end(String(error));
      });
      async function handle() {
        const message = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const request = { message, headers: req.headers };
        fixture.requests.push(request);
        if (await fixture.onRequest?.(request, res)) return;
        const reply = (result, headers = {}) => {
          res.writeHead(200, { "content-type": "application/json", ...headers });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
        };
        if (message.method === "initialize") {
          if (fixture.initializeStatus !== 200) {
            res.writeHead(fixture.initializeStatus).end();
            return;
          }
          const session = `session-${++nextSession}`;
          sessions.add(session);
          reply(
            { protocolVersion: message.params.protocolVersion, capabilities: {} },
            fixture.issueSessionIds ? { "mcp-session-id": session } : {},
          );
          return;
        }
        if (fixture.issueSessionIds && !sessions.has(req.headers["mcp-session-id"])) {
          res.writeHead(404).end("Session not found");
          return;
        }
        if (message.method === "notifications/initialized" || message.method === "notifications/cancelled") {
          res.writeHead(202).end();
          return;
        }
        if (message.method === "tools/list") {
          reply({ tools: fixture.tools });
          return;
        }
        if (message.method === "ping") {
          reply({});
          return;
        }
        if (message.method === "tools/call") {
          if (fixture.rejectCalls || fixture.callStatus !== 200) {
            res.writeHead(fixture.rejectCalls ? 404 : fixture.callStatus).end();
            return;
          }
          fixture.executions.push(request);
          reply({ content: [{ type: "text", text: JSON.stringify(message.params.arguments) }] });
          return;
        }
        res.writeHead(400).end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  fixture.url = `http://127.0.0.1:${server.address().port}/mcp`;
  fixture.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  t?.after(() => fixture.close());
  return fixture;
}
