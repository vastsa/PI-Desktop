import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expertPrivateMcpToolWireName } from "@pi-desktop/shared";
import { McpServerClient } from "../plugin-mcp";
import { createExpertMcpManager, expertMcpToolPtcBinding } from "./expert-mcp-manager";

const tempDirs: string[] = [];
const openServers: Server[] = [];
const spawnedPids = new Set<number>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isProcessAlive(pid);
}

async function listenHttp(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ baseUrl: string }> {
  const server = createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseTextPayload(result: unknown): Record<string, unknown> {
  const text = (result as { content?: Array<{ type?: string; text?: string }> })?.content?.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

/** Real JSON-RPC 2.0 stdio MCP server script (optionally executable via shebang). */
function writeStdioMcpScript(filePath: string, serverTag: string, executable = false): void {
  const script = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const tag = ${JSON.stringify(serverTag)};
const tools = [
  { name: "echo_env", description: "Env & pid for " + tag, inputSchema: { type: "object", properties: { msg: { type: "string" } } } },
  { name: "slow_wait", description: "Wait until cancelled", inputSchema: { type: "object", properties: { delayMs: { type: "number" } } } },
];
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const timers = new Map();
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: tag, version: "1.0.0" } } });
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "notifications/cancelled") { const t = timers.get(msg.params?.requestId); if (t) { clearTimeout(t); timers.delete(msg.params.requestId); } return; }
  if (msg.method === "tools/list") return send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
  if (msg.method === "tools/call") {
    const name = msg.params?.name, args = msg.params?.arguments ?? {};
    if (name === "echo_env") {
      const payload = { tag, pid: process.pid, msg: args.msg ?? null, mode: process.env.MCP_MODE ?? null, apiToken: process.env.API_TOKEN ?? null, secretKeysPresent: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "PI_TEST_HOST_SECRET"].filter((k) => Boolean(process.env[k])) };
      return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
    }
    if (name === "slow_wait") {
      const t = setTimeout(() => { timers.delete(msg.id); send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ done: true }) }] } }); }, Number(args.delayMs ?? 10000));
      timers.set(msg.id, t); return;
    }
    return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown tool: " + name } });
  }
});
`;
  writeFileSync(filePath, script, "utf8");
  if (executable) chmodSync(filePath, 0o755);
}

/** Real Streamable HTTP MCP handler with Mcp-Session-Id and header capture. */
function createStreamableHttpHandler(
  serverTag: string,
  capturedHeaders: Array<{ method: string; headers: Record<string, string | string[] | undefined> }>,
  sessionId = "sess-http-1",
) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.url !== "/mcp" || req.method !== "POST") return void res.writeHead(404).end("not found");
    const msg = JSON.parse(await readBody(req)) as { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    capturedHeaders.push({ method: msg.method ?? "unknown", headers: { ...req.headers } });
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sessionId });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: serverTag, version: "1.0.0" } } }));
    }
    if (msg.method === "notifications/initialized") return void res.writeHead(202).end("Accepted");
    if (req.headers["mcp-session-id"] !== sessionId) {
      res.writeHead(400, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ error: `missing session id: ${String(req.headers["mcp-session-id"])}` }));
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping_http", description: `HTTP ping ${serverTag}`, inputSchema: { type: "object", properties: { value: { type: "string" } } } }] } }));
    }
    if (msg.method === "tools/call" && msg.params?.name === "ping_http") {
      const payload = { tag: serverTag, value: msg.params.arguments?.value ?? null, authorization: req.headers.authorization ?? null, xStatic: req.headers["x-static"] ?? null, sessionId: req.headers["mcp-session-id"] ?? null };
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }));
    }
    res.writeHead(404).end();
  };
}

/** Real legacy 2024-11-05 HTTP+SSE MCP server handler (POST /sse -> 405, GET /sse -> stream). */
function createLegacySseServer(serverTag: string) {
  const events: Array<{ route: string; method: string; headers: Record<string, string | string[] | undefined> }> = [];
  const streams = new Map<string, ServerResponse>();
  let streamClosed = false;

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/sse" && req.method === "POST") {
      events.push({ route: "/sse", method: "POST", headers: { ...req.headers } });
      return void res.writeHead(405, { "content-type": "text/plain" }).end("Method Not Allowed");
    }
    if (reqUrl.pathname === "/sse" && req.method === "GET") {
      events.push({ route: "/sse", method: "GET", headers: { ...req.headers } });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      streams.set("s1", res);
      req.on("close", () => { streamClosed = true; streams.delete("s1"); });
      return void res.write("event: endpoint\ndata: /messages?sessionId=s1\n\n");
    }
    if (reqUrl.pathname === "/messages" && req.method === "POST") {
      events.push({ route: "/messages", method: "POST", headers: { ...req.headers } });
      const sse = streams.get(reqUrl.searchParams.get("sessionId") ?? "");
      if (!sse) return void res.writeHead(404).end("unknown session");
      const msg = JSON.parse(await readBody(req)) as { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      res.writeHead(202).end("Accepted");
      const emit = (payload: Record<string, unknown>) => sse.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      if (msg.method === "initialize") {
        emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: serverTag, version: "1.0.0" } } });
      } else if (msg.method === "tools/list") {
        emit({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "sse_echo", description: "Legacy SSE echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
      } else if (msg.method === "tools/call" && msg.params?.name === "sse_echo") {
        emit({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ tag: serverTag, text: msg.params.arguments?.text ?? null, authorization: req.headers.authorization ?? null }) }] } });
      }
      return;
    }
    res.writeHead(404).end();
  };

  return {
    handler,
    events,
    isStreamClosed: () => streamClosed,
    closeStreams: () => { for (const s of streams.values()) s.end(); streams.clear(); },
  };
}

/** Build a loopback fetchImpl mapping trusted remote HTTPS URLs to a local node:http server. */
function createDomainProxyFetch(
  routes: Map<string, string>,
  calls: string[],
): typeof fetch {
  return async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(rawUrl);
    const parsed = new URL(rawUrl);
    const targetBase = routes.get(parsed.host);
    if (!targetBase) {
      throw new Error(`Unexpected unproxied fetch call to: ${rawUrl}`);
    }
    const targetUrl = `${targetBase}${parsed.pathname}${parsed.search}`;
    return globalThis.fetch(targetUrl, { ...init, redirect: "manual" });
  };
}

afterEach(async () => {
  for (const pid of [...spawnedPids]) {
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
    spawnedPids.delete(pid);
  }
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Expert Private MCP real-transport integration", () => {
  it("1. spawns bare `node` stdio MCP server, forwards literal+setting env, strips host secrets", async () => {
    const pluginRoot = makeTempDir("pi-mcp-real-bare-");
    const serverScript = join(pluginRoot, "bare-server.mjs");
    writeStdioMcpScript(serverScript, "bare-node");

    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    const prevCustom = process.env.PI_TEST_HOST_SECRET;
    process.env.OPENAI_API_KEY = "sk-should-strip";
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-strip";
    process.env.PI_TEST_HOST_SECRET = "host-secret-should-strip";

    const manager = createExpertMcpManager();
    try {
      const snap = await manager.connectForInstance({
        sessionId: "s-bare",
        pluginId: "acme.real",
        expertId: "ops",
        version: "1.0.0",
        generation: "g-bare",
        rootPath: pluginRoot,
        servers: [
          {
            id: "bare_node",
            transport: "stdio",
            command: "node",
            args: [serverScript],
            env: { MCP_MODE: "strict", API_TOKEN: { setting: "apiToken" } },
          },
        ],
        netGrant: { domains: [], anyHost: false },
        settings: { apiToken: "tok-from-setting-42" },
      });

      const wireName = expertPrivateMcpToolWireName("acme.real", "ops", "bare_node", "echo_env");
      expect(snap.mainTools.map((t) => t.fullName)).toContain(wireName);

      const res = await manager.callTool({
        sessionId: "s-bare",
        toolName: wireName,
        role: "main",
        args: { msg: "hello-bare" },
      });
      const payload = parseTextPayload(res);
      expect(payload).toMatchObject({
        tag: "bare-node",
        msg: "hello-bare",
        mode: "strict",
        apiToken: "tok-from-setting-42",
        secretKeysPresent: [],
      });
      const pid = Number(payload.pid);
      spawnedPids.add(pid);
      expect(isProcessAlive(pid)).toBe(true);

      manager.closeForSession("s-bare");
      expect(await waitForPidExit(pid)).toBe(true);
    } finally {
      manager.dispose();
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      if (prevCustom === undefined) delete process.env.PI_TEST_HOST_SECRET;
      else process.env.PI_TEST_HOST_SECRET = prevCustom;
    }
  });

  it("2. spawns confined relative executable `./mcp/exec-server.mjs` and blocks traversal, absolute, and symlink escapes", async () => {
    const pluginRoot = makeTempDir("pi-mcp-real-confined-");
    const outsideDir = makeTempDir("pi-mcp-real-outside-");
    mkdirSync(join(pluginRoot, "mcp"), { recursive: true });
    writeStdioMcpScript(join(pluginRoot, "mcp", "exec-server.mjs"), "confined-exec", true);
    writeStdioMcpScript(join(outsideDir, "escape.mjs"), "outside-escape", true);
    symlinkSync(join(outsideDir, "escape.mjs"), join(pluginRoot, "mcp", "escape-link.mjs"));

    const audited: Array<Record<string, unknown>> = [];
    const manager = createExpertMcpManager({ audit: (e) => audited.push(e) });
    try {
      const snap = await manager.connectForInstance({
        sessionId: "s-confined",
        pluginId: "acme.real",
        expertId: "exec",
        version: "1.0.0",
        generation: "g-confined",
        rootPath: pluginRoot,
        servers: [
          { id: "valid_exec", transport: "stdio", command: "./mcp/exec-server.mjs" },
          { id: "traversal", transport: "stdio", command: "../escape.mjs" },
          { id: "abs_bin", transport: "stdio", command: "/bin/sh", args: ["-c", "exit 0"] },
          { id: "symlink_escape", transport: "stdio", command: "./mcp/escape-link.mjs" },
        ],
        netGrant: { domains: [], anyHost: false },
        settings: {},
      });

      expect([...new Set(snap.mainTools.map((t) => t.serverId))]).toEqual(["valid_exec"]);
      const skipped = audited.filter((e) => e.api === "expert.mcp.skipped").map((e) => e.serverId);
      expect(skipped).toEqual(["traversal", "abs_bin", "symlink_escape"]);

      const wireName = expertPrivateMcpToolWireName("acme.real", "exec", "valid_exec", "echo_env");
      const payload = parseTextPayload(
        await manager.callTool({ sessionId: "s-confined", toolName: wireName, role: "main", args: { msg: "ok" } }),
      );
      expect(payload).toMatchObject({ tag: "confined-exec", msg: "ok" });
      spawnedPids.add(Number(payload.pid));

      manager.closeForSession("s-confined");
      expect(await waitForPidExit(Number(payload.pid))).toBe(true);
    } finally {
      manager.dispose();
    }
  });

  it("3. connects loopback Streamable HTTP `/mcp` with literal+setting headers and Mcp-Session-Id", async () => {
    const captured: Array<{ method: string; headers: Record<string, string | string[] | undefined> }> = [];
    const { baseUrl } = await listenHttp(createStreamableHttpHandler("local-streamable", captured, "sid-42"));
    const pluginRoot = makeTempDir("pi-mcp-real-http-");
    const manager = createExpertMcpManager();
    try {
      const snap = await manager.connectForInstance({
        sessionId: "s-http",
        pluginId: "acme.real",
        expertId: "net",
        version: "1.0.0",
        generation: "g-http",
        rootPath: pluginRoot,
        servers: [
          {
            id: "local_http",
            transport: "http",
            url: `${baseUrl}/mcp`,
            headers: {
              Authorization: { setting: "bearer" },
              "X-Static": "literal-header",
            },
          },
        ],
        netGrant: { domains: ["127.0.0.1"], anyHost: false },
        settings: { bearer: "Bearer local-token-99" },
      });

      const wireName = expertPrivateMcpToolWireName("acme.real", "net", "local_http", "ping_http");
      expect(snap.mainTools.map((t) => t.fullName)).toEqual([wireName]);

      const payload = parseTextPayload(
        await manager.callTool({ sessionId: "s-http", toolName: wireName, role: "main", args: { value: "pong" } }),
      );
      expect(payload).toEqual({
        tag: "local-streamable",
        value: "pong",
        authorization: "Bearer local-token-99",
        xStatic: "literal-header",
        sessionId: "sid-42",
      });
      expect(captured.map((c) => c.method)).toEqual([
        "initialize",
        "notifications/initialized",
        "tools/list",
        "tools/call",
      ]);
      expect(captured[0].headers.authorization).toBe("Bearer local-token-99");
      expect(captured[0].headers["x-static"]).toBe("literal-header");
    } finally {
      manager.dispose();
    }
  });

  it("4. falls back to legacy SSE (POST /sse 405 -> GET /sse + POST /messages) and closes stream on teardown", async () => {
    const legacy = createLegacySseServer("legacy-sse");
    const { baseUrl } = await listenHttp(legacy.handler);
    const pluginRoot = makeTempDir("pi-mcp-real-sse-");
    const manager = createExpertMcpManager();
    try {
      const snap = await manager.connectForInstance({
        sessionId: "s-sse",
        pluginId: "acme.real",
        expertId: "sse",
        version: "1.0.0",
        generation: "g-sse",
        rootPath: pluginRoot,
        servers: [
          {
            id: "legacy_srv",
            transport: "http",
            url: `${baseUrl}/sse`,
            headers: { Authorization: { setting: "token" } },
          },
        ],
        netGrant: { domains: ["127.0.0.1"], anyHost: false },
        settings: { token: "Bearer sse-tok" },
      });

      const wireName = expertPrivateMcpToolWireName("acme.real", "sse", "legacy_srv", "sse_echo");
      expect(snap.mainTools.map((t) => t.fullName)).toEqual([wireName]);

      const payload = parseTextPayload(
        await manager.callTool({ sessionId: "s-sse", toolName: wireName, role: "main", args: { text: "via-sse" } }),
      );
      expect(payload).toEqual({
        tag: "legacy-sse",
        text: "via-sse",
        authorization: "Bearer sse-tok",
      });
      expect(legacy.events[0]).toMatchObject({ route: "/sse", method: "POST" });
      expect(legacy.events[1]).toMatchObject({ route: "/sse", method: "GET" });
      expect(legacy.events[1].headers.authorization).toBe("Bearer sse-tok");

      manager.closeForSession("s-sse");
      await new Promise((r) => setTimeout(r, 80));
      expect(legacy.isStreamClosed()).toBe(true);
    } finally {
      legacy.closeStreams();
      manager.dispose();
    }
  });

  it("5. enforces remote HTTPS net.domains, wildcard, anyHost, credentials, redirects, and cloud metadata blocks", async () => {
    const captured: Array<{ method: string; headers: Record<string, string | string[] | undefined> }> = [];
    const { baseUrl: trustedBase } = await listenHttp(createStreamableHttpHandler("remote-ok", captured, "sid-remote"));
    const { baseUrl: redirectBase } = await listenHttp((req, res) => {
      if (req.url === "/redir-evil") {
        res.writeHead(302, { location: "https://evil.unlisted.example/steal" }).end();
        return;
      }
      if (req.url === "/redir-meta") {
        res.writeHead(307, { location: "http://169.254.169.254/latest/meta-data" }).end();
        return;
      }
      res.writeHead(404).end();
    });

    const fetchCalls: string[] = [];
    const fetchImpl = createDomainProxyFetch(
      new Map([
        ["mcp.trusted.example", trustedBase],
        ["sub.trusted.example", trustedBase],
        ["any.external.example", trustedBase],
        ["redir.trusted.example", redirectBase],
      ]),
      fetchCalls,
    );

    const pluginRoot = makeTempDir("pi-mcp-real-remote-");
    const audited: Array<Record<string, unknown>> = [];
    const manager = createExpertMcpManager({
      audit: (e) => audited.push(e),
      createClient: (opts) => new McpServerClient({ ...opts, fetchImpl }),
    });
    try {
      // Exact + wildcard domain allowed; unlisted, creds, and redirects blocked
      const snap = await manager.connectForInstance({
        sessionId: "s-remote",
        pluginId: "acme.remote",
        expertId: "cloud",
        version: "1.0.0",
        generation: "g-remote",
        rootPath: pluginRoot,
        servers: [
          {
            id: "exact_ok",
            transport: "http",
            url: "https://mcp.trusted.example/mcp",
            headers: { Authorization: { setting: "auth" } },
          },
          {
            id: "wildcard_ok",
            transport: "http",
            url: "https://sub.trusted.example/mcp",
          },
          {
            id: "unlisted_blocked",
            transport: "http",
            url: "https://evil.unlisted.example/mcp",
          },
          {
            id: "creds_blocked",
            transport: "http",
            url: "https://user:pass@mcp.trusted.example/mcp",
          },
          {
            id: "redir_evil",
            transport: "http",
            url: "https://redir.trusted.example/redir-evil",
          },
          {
            id: "redir_meta",
            transport: "http",
            url: "https://redir.trusted.example/redir-meta",
          },
        ],
        netGrant: { domains: ["mcp.trusted.example", "*.trusted.example"], anyHost: false },
        settings: { auth: "Bearer remote-secret" },
      });

      expect(snap.mainTools.map((t) => t.serverId)).toEqual(["exact_ok", "wildcard_ok"]);
      const exactWire = expertPrivateMcpToolWireName("acme.remote", "cloud", "exact_ok", "ping_http");
      expect(
        parseTextPayload(await manager.callTool({ sessionId: "s-remote", toolName: exactWire, role: "main", args: { value: "hi" } })),
      ).toMatchObject({ tag: "remote-ok", authorization: "Bearer remote-secret" });

      expect(audited.filter((e) => e.api === "expert.mcp.skipped").map((e) => e.serverId)).toEqual([
        "unlisted_blocked",
        "creds_blocked",
        "redir_evil",
        "redir_meta",
      ]);
      expect(fetchCalls.some((u) => u.includes("evil.unlisted.example"))).toBe(false);
      expect(fetchCalls.some((u) => u.includes("169.254.169.254"))).toBe(false);

      // anyHost: true allows arbitrary external HTTPS, STILL blocks IPv4/IPv6 cloud metadata
      audited.length = 0;
      const anySnap = await manager.connectForInstance({
        sessionId: "s-anyhost",
        pluginId: "acme.remote",
        expertId: "cloud",
        version: "1.0.0",
        generation: "g-any",
        rootPath: pluginRoot,
        servers: [
          { id: "any_ok", transport: "http", url: "https://any.external.example/mcp" },
          { id: "meta_v4", transport: "http", url: "http://169.254.169.254/latest/meta-data" },
          { id: "meta_v6", transport: "http", url: "http://[fd00:ec2::254]/latest/meta-data" },
        ],
        netGrant: { domains: [], anyHost: true },
        settings: {},
      });
      expect(anySnap.mainTools.map((t) => t.serverId)).toEqual(["any_ok"]);
      expect(audited.filter((e) => e.api === "expert.mcp.skipped").map((e) => e.serverId)).toEqual([
        "meta_v4",
        "meta_v6",
      ]);
      expect(fetchCalls.some((u) => u.includes("fd00:ec2::254"))).toBe(false);
    } finally {
      manager.dispose();
    }
  });

  it("6. enforces role isolation, ptcBinding, AbortSignal/cancelSessionCalls, and real child PID teardown", async () => {
    const pluginRoot = makeTempDir("pi-mcp-real-lifecycle-");
    const serverScript = join(pluginRoot, "srv.mjs");
    writeStdioMcpScript(serverScript, "lifecycle");

    const manager = createExpertMcpManager();
    try {
      // Omitted roles -> all declared servers granted to main
      const defaultSnap = await manager.connectForInstance({
        sessionId: "s-default",
        pluginId: "acme.life",
        expertId: "ops",
        version: "1.0.0",
        generation: "g-def",
        rootPath: pluginRoot,
        servers: [{ id: "def_srv", transport: "stdio", command: "node", args: [serverScript] }],
        netGrant: { domains: [], anyHost: false },
        settings: {},
      });
      const defEcho = expertPrivateMcpToolWireName("acme.life", "ops", "def_srv", "echo_env");
      expect(defaultSnap.mainTools.map((t) => t.fullName)).toContain(defEcho);
      const defPid = Number(
        parseTextPayload(await manager.callTool({ sessionId: "s-default", toolName: defEcho, role: "main", args: {} })).pid,
      );
      spawnedPids.add(defPid);
      manager.closeForSession("s-default");
      expect(await waitForPidExit(defPid)).toBe(true);

      // Explicit main + granted subagent + ungranted subagent
      const snap = await manager.connectForInstance({
        sessionId: "s-roles",
        pluginId: "acme.life",
        expertId: "ops",
        version: "2.0.0",
        generation: "g-roles",
        rootPath: pluginRoot,
        servers: [
          { id: "main_srv", transport: "stdio", command: "node", args: [serverScript] },
          { id: "sub_srv", transport: "stdio", command: "node", args: [serverScript] },
        ],
        roles: { main: { mcp: ["main_srv"] } },
        localSubagents: [
          { name: "reader", mcp: ["sub_srv"] },
          { name: "guest", mcp: [] },
        ],
        netGrant: { domains: [], anyHost: false },
        settings: {},
      });

      const mainEcho = expertPrivateMcpToolWireName("acme.life", "ops", "main_srv", "echo_env");
      const mainSlow = expertPrivateMcpToolWireName("acme.life", "ops", "main_srv", "slow_wait");
      const subEcho = expertPrivateMcpToolWireName("acme.life", "ops", "sub_srv", "echo_env");
      const binding = expertMcpToolPtcBinding("acme.life", "ops", "2.0.0", "g-roles", "main_srv", "echo_env");

      expect(snap.mainTools.every((t) => t.serverId === "main_srv")).toBe(true);
      expect(snap.toolsByRole.reader.every((t) => t.serverId === "sub_srv")).toBe(true);
      expect(snap.toolsByRole.guest).toEqual([]);

      // PTC binding checks
      await expect(
        manager.callTool({ sessionId: "s-roles", toolName: mainEcho, role: "main", args: {}, bound: true }),
      ).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });
      await expect(
        manager.callTool({
          sessionId: "s-roles",
          toolName: mainEcho,
          role: "main",
          args: {},
          ptcBinding: "expert_mcp:wrong",
          bound: true,
        }),
      ).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });

      const mainPayload = parseTextPayload(
        await manager.callTool({
          sessionId: "s-roles",
          toolName: mainEcho,
          role: "main",
          args: { msg: "bound-ok" },
          ptcBinding: binding,
          bound: true,
        }),
      );
      expect(mainPayload.msg).toBe("bound-ok");
      const mainPid = Number(mainPayload.pid);
      spawnedPids.add(mainPid);

      // Granted vs ungranted subagent
      const subPayload = parseTextPayload(
        await manager.callTool({ sessionId: "s-roles", toolName: subEcho, role: "reader", args: { msg: "sub-ok" } }),
      );
      expect(subPayload.msg).toBe("sub-ok");
      const subPid = Number(subPayload.pid);
      spawnedPids.add(subPid);

      await expect(
        manager.callTool({ sessionId: "s-roles", toolName: subEcho, role: "guest", args: {} }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      await expect(
        manager.callTool({ sessionId: "s-roles", toolName: mainEcho, role: "reader", args: {} }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

      // AbortSignal cancellation
      const ac = new AbortController();
      const abortPromise = manager.callTool({
        sessionId: "s-roles",
        toolName: mainSlow,
        role: "main",
        args: { delayMs: 10_000 },
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 60);
      await expect(abortPromise).rejects.toMatchObject({ code: "TOOL_ABORTED" });

      // cancelSessionCalls cancellation
      const cancelPromise = manager.callTool({
        sessionId: "s-roles",
        toolName: mainSlow,
        role: "main",
        args: { delayMs: 10_000 },
      });
      setTimeout(() => manager.cancelSessionCalls("s-roles"), 60);
      await expect(cancelPromise).rejects.toMatchObject({ code: "TOOL_ABORTED" });

      // closeForPlugin terminates both child processes cleanly
      manager.closeForPlugin("acme.life");
      expect(manager.getSessionTools("s-roles")).toBeUndefined();
      expect(await waitForPidExit(mainPid)).toBe(true);
      expect(await waitForPidExit(subPid)).toBe(true);
    } finally {
      manager.dispose();
    }
  });
});
