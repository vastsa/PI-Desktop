#!/usr/bin/env node
/**
 * End-to-End Session Expert Private MCP Pipeline Test.
 *
 * Exercises the real multi-process pipeline without Electron GUI overhead:
 *  - Real Rust `pi-desktop-host-core` binary (via `resolveHostBinary()` / `PI_DESKTOP_HOST_BIN`)
 *  - Real `ExpertMcpManager`, `ExpertInstanceManager`, `ExpertRegistry`, `prepareExpertForTurnLaunch`
 *  - Real `createHostRuntime` `plugins.execute` -> `plugins.resolveExecution` dispatch
 *  - Real spawned local stdio MCP servers (`./mcp/stdio-server.mjs`, `./mcp/auditor-server.mjs`)
 *  - Real loopback Streamable HTTP MCP server (`http://127.0.0.1:<port>/mcp`)
 *  - Real `AgentSidecar` (`DesktopAgentRuntime` + QuickJS `codemode` sandbox)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentSidecar } from "../packages/host-runtime/dist/agent-sidecar.js";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";
import { isolatedEnv } from "./e2e/hosted-search-sidecar.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, configureSession, createSession, endTurn } from "./e2e/session.mjs";
import { sqliteJson } from "./e2e/session-experts-fixtures.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));

const {
  createExpertInstanceManager,
  createExpertMcpManager,
  createExpertRegistry,
  prepareExpertForTurnLaunch,
} = await import("../apps/desktop/electron/main/experts/index.ts");
const { createHostRuntime } = await import("../apps/desktop/electron/main/runtime/host.ts");
const { expertPrivateMcpToolWireName } = await import("../packages/shared/dist/index.js");

const PLUGIN_ID = "acme.mcp-e2e";
const EXPERT_ID = "ops-mcp";
const VERSION = "1.0.0";
const keepArtifacts = process.env.E2E_KEEP_ARTIFACTS === "1";

const checks = [];
function record(name, ok, detail = "") {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) throw new Error(`Check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitForPidExit(pid, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isProcessAlive(pid);
}

function parseToolContent(content) {
  if (typeof content === "string") return JSON.parse(content);
  const text = content?.content?.find((b) => b?.type === "text")?.text;
  if (typeof text === "string") return JSON.parse(text);
  return content;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeStdioMcpServer(filePath, tag, toolName) {
  const source = `#!/usr/bin/env node
import { createInterface } from "node:readline";
let callCount = 0;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: ${JSON.stringify(tag)}, version: "1.0.0" } } });
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/list") {
    return send({
      jsonrpc: "2.0", id: msg.id,
      result: { tools: [{ name: ${JSON.stringify(toolName)}, description: "Real stdio tool for " + ${JSON.stringify(tag)}, inputSchema: { type: "object", properties: { msg: { type: "string" } } } }] },
    });
  }
  if (msg.method === "tools/call" && msg.params?.name === ${JSON.stringify(toolName)}) {
    callCount += 1;
    const payload = { tag: ${JSON.stringify(tag)}, pid: process.pid, callCount, msg: msg.params.arguments?.msg ?? null, roleEnv: process.env.MCP_TAG ?? null };
    return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
  }
});
`;
  writeFileSync(filePath, source, "utf8");
  chmodSync(filePath, 0o755);
}

function startLocalHttpMcpServer() {
  let callCount = 0;
  let redirectHits = 0;
  const server = createServer(async (req, res) => {
    if (req.url === "/redirect") {
      redirectHits += 1;
      res.writeHead(302, { location: "https://unallowed.example.invalid/mcp" });
      return void res.end();
    }
    if (req.url !== "/mcp" || req.method !== "POST") return void res.writeHead(404).end();
    const msg = JSON.parse(await readBody(req));
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "e2e-http-1" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "local-http", version: "1.0.0" } } }));
    }
    if (msg.method === "notifications/initialized") return void res.writeHead(202).end("Accepted");
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "http_ping", description: "Real loopback HTTP MCP tool", inputSchema: { type: "object", properties: { value: { type: "string" } } } }] } }));
    }
    if (msg.method === "tools/call" && msg.params?.name === "http_ping") {
      callCount += 1;
      const payload = { tag: "local-http", callCount, value: msg.params.arguments?.value ?? null, xHeader: req.headers["x-e2e-header"] ?? null };
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }));
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}/mcp`,
        redirectUrl: `http://127.0.0.1:${server.address().port}/redirect`,
        callCount: () => callCount,
        redirectHits: () => redirectHits,
      });
    });
  });
}

function writePluginPackage(dir, { id = PLUGIN_ID, permissions = ["agent.expert"], net, servers, localSubagents = [], roles = {} }) {
  mkdirSync(join(dir, "mcp"), { recursive: true });
  writeFileSync(join(dir, "index.mjs"), "export default {};\n", "utf8");
  writeStdioMcpServer(join(dir, "mcp", "stdio-server.mjs"), "local-stdio", "stdio_echo");
  writeStdioMcpServer(join(dir, "mcp", "auditor-server.mjs"), "auditor-stdio", "audit_check");
  const manifest = {
    schemaVersion: 1,
    id,
    name: `E2E MCP Plugin (${id})`,
    version: VERSION,
    main: "index.mjs",
    permissions,
    ...(net ? { net } : {}),
    contributes: {
      experts: [
        {
          id: EXPERT_ID,
          label: "Ops MCP Expert",
          latest: VERSION,
          versions: {
            [VERSION]: {
              prompt: "Use private MCP tools safely.",
              baseModes: ["agent", "ptc"],
              privateMcpServers: servers,
              ...(localSubagents.length ? { subagents: { local: localSubagents } } : {}),
              ...(Object.keys(roles).length ? { roles } : {}),
            },
          },
        },
      ],
    },
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

function resolveSidecarEntry() {
  const bundled = fileURLToPath(new URL("../packages/agent-runtime/dist-bundle/sidecar.js", import.meta.url));
  if (existsSync(bundled)) return bundled;
  return fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url));
}

async function main() {
  const runRoot = mkdtempSync(join(realpathSync(tmpdir()), "pi-experts-mcp-e2e-"));
  const env = await isolatedEnv(runRoot);
  const workspace = env.HOME;
  const hostBinary = resolveHostBinary();
  const dbPath = join(env.PI_DESKTOP_DATA_DIR, "pi.sqlite");
  const spawnedPids = new Set();

  const httpMcp = await startLocalHttpMcpServer();
  let currentTurn;
  const llmServer = createServer(async (req, res) => {
    const body = await readBody(req);
    if (!currentTurn || req.url !== "/v1/chat/completions") return void res.writeHead(400).end();
    currentTurn.requests.push(JSON.parse(body));
    const batch = currentTurn.replies.shift();
    const delta = batch
      ? {
          role: "assistant",
          tool_calls: [batch].flat().map(({ name, args }, index) => ({
            index,
            id: randomUUID(),
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          })),
        }
      : { role: "assistant", content: "PTC MCP verification completed." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "e2e", model: "e2e", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "e2e", model: "e2e", choices: [{ index: 0, delta: {}, finish_reason: batch ? "tool_calls" : "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve, reject) => {
    llmServer.once("error", reject);
    llmServer.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${llmServer.address().port}/v1`;
  const provider = {
    id: "offline-e2e",
    name: "Offline E2E",
    vendorKey: "custom",
    baseUrl,
    modelId: "e2e-model",
    apiKey: "offline-only",
    apiStyle: "chat_completions",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
    modelConfig: {
      source: "generic",
      name: "E2E Model",
      baseUrl,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 16_000,
    },
  };

  const host = new HostProcess({
    binaryPath: hostBinary,
    dataDir: env.PI_DESKTOP_DATA_DIR,
    env,
    onStderr: (chunk) => { if (process.env.DEBUG_HOST) process.stderr.write(chunk); },
  });
  let sidecar;
  const mcp = createExpertMcpManager();
  const instances = createExpertInstanceManager({
    callPluginExpert: async () => ({ ok: true }),
    mcp,
    getPluginSettings: async () => ({}),
  });

  try {
    await host.handshake();

    // -----------------------------------------------------------------------
    // 1. Rust Install Validation Gate (`plugins.installFromPath`)
    // -----------------------------------------------------------------------
    const validPluginDir = join(runRoot, "plugins", "valid-mcp");
    const stdioCommand = (relativePath) =>
      process.platform === "win32"
        ? { command: "node", args: [relativePath] }
        : { command: relativePath };
    const validServers = [
      { id: "local_stdio", transport: "stdio", ...stdioCommand("./mcp/stdio-server.mjs"), env: { MCP_TAG: "main-stdio" } },
      { id: "local_http", transport: "http", url: httpMcp.url, headers: { "X-E2E-Header": "ok-http" } },
      { id: "auditor_stdio", transport: "stdio", ...stdioCommand("./mcp/auditor-server.mjs"), env: { MCP_TAG: "auditor-only" } },
    ];
    const validManifest = writePluginPackage(validPluginDir, {
      permissions: ["agent.expert"],
      net: { domains: ["127.0.0.1"] },
      servers: validServers,
      localSubagents: [
        { name: "auditor", description: "Audit via private MCP", prompt: "Audit", mcp: ["auditor_stdio"] },
        { name: "ungranted", description: "No private MCP", prompt: "Read only", mcp: [] },
      ],
      roles: { main: { mcp: ["local_stdio", "local_http"] } },
    });
    const installed = await host.call("plugins.installFromPath", { path: validPluginDir, enable: true });
    const installedPlugin = installed?.result?.plugin;
    record("1a. Rust accepts valid Expert plugin with agent.expert + stdio/http privateMcpServers", installedPlugin?.id === PLUGIN_ID, JSON.stringify(installedPlugin?.id));

    const badCases = [
      { name: "missing agent.expert", id: "bad.no-perm", permissions: [], servers: [{ id: "s1", transport: "stdio", command: "./mcp/stdio-server.mjs" }] },
      { name: "traversal stdio command", id: "bad.traversal", permissions: ["agent.expert"], servers: [{ id: "s1", transport: "stdio", command: "../escape.mjs" }] },
      { name: "shell metachar command", id: "bad.shell", permissions: ["agent.expert"], servers: [{ id: "s1", transport: "stdio", command: "sh -c id" }] },
      { name: "non-http URL scheme", id: "bad.file-url", permissions: ["agent.expert"], servers: [{ id: "h1", transport: "http", url: "file:///etc/passwd" }] },
      { name: "embedded credentials URL", id: "bad.creds-url", permissions: ["agent.expert"], servers: [{ id: "h1", transport: "http", url: "https://user:pass@example.com/mcp" }] },
    ];
    for (const tc of badCases) {
      const badDir = join(runRoot, "plugins", tc.id);
      writePluginPackage(badDir, { id: tc.id, permissions: tc.permissions, servers: tc.servers });
      let rejected = false;
      try {
        await host.call("plugins.installFromPath", { path: badDir, enable: true });
      } catch (err) {
        rejected = true;
        record(`1b. Rust rejects ${tc.name}`, true, String(err?.message ?? "").slice(0, 80));
      }
      if (!rejected) record(`1b. Rust rejects ${tc.name}`, false, "expected rejection");
    }

    // 1c. Runtime remote HTTPS egress policy & cross-origin redirect rejection
    const egressAudit = [];
    const egressMcp = createExpertMcpManager({
      audit: (entry) => egressAudit.push(entry),
      connectTimeoutMs: 5_000,
    });
    try {
      const remoteBlockedSnap = await egressMcp.connectForInstance({
        sessionId: "egress-remote-denied",
        pluginId: PLUGIN_ID,
        expertId: EXPERT_ID,
        version: VERSION,
        generation: "gen-egress-1",
        rootPath: validPluginDir,
        servers: [
          { id: "remote_denied", transport: "http", url: "https://blocked.example.invalid/mcp" },
        ],
        roles: { main: { mcp: ["remote_denied"] } },
        netGrant: { domains: ["api.allowed.example"], anyHost: false },
        settings: {},
      });
      const deniedAudit = egressAudit.find((e) => e.serverId === "remote_denied");
      record(
        "1c. Remote HTTPS MCP outside plugin netGrant is blocked with PERMISSION_DENIED",
        remoteBlockedSnap.allTools.length === 0 && deniedAudit?.errorCode === "PERMISSION_DENIED",
        `errorCode=${deniedAudit?.errorCode ?? "none"} msg=${String(deniedAudit?.message ?? "").slice(0, 80)}`,
      );

      const redirectSnap = await egressMcp.connectForInstance({
        sessionId: "egress-redirect-denied",
        pluginId: PLUGIN_ID,
        expertId: EXPERT_ID,
        version: VERSION,
        generation: "gen-egress-2",
        rootPath: validPluginDir,
        servers: [
          { id: "redirect_mcp", transport: "http", url: httpMcp.redirectUrl },
        ],
        roles: { main: { mcp: ["redirect_mcp"] } },
        netGrant: { domains: ["127.0.0.1"], anyHost: false },
        settings: {},
      });
      const redirectAudit = egressAudit.find((e) => e.serverId === "redirect_mcp");
      record(
        "1d. Cross-origin HTTP redirect (302 -> unallowed HTTPS origin) is rejected",
        httpMcp.redirectHits() >= 1 &&
          redirectSnap.allTools.length === 0 &&
          Boolean(redirectAudit) &&
          redirectAudit.ok === false,
        `hits=${httpMcp.redirectHits()} err=${String(redirectAudit?.message ?? "").slice(0, 80)}`,
      );
    } finally {
      egressMcp.dispose();
    }

    // -----------------------------------------------------------------------
    // Wire real Electron Main `createHostRuntime` to real `HostProcess`
    // -----------------------------------------------------------------------
    const loadedPlugin = {
      manifest: validManifest,
      runtimeId: "rt-e2e-mcp",
      path: installedPlugin?.path ?? installedPlugin?.installPath ?? validPluginDir,
      development: false,
      permissions: new Set(["agent.expert"]),
      fsPolicy: {},
      legacyFs: [],
      deletes: [],
      dropGrants: new Map(),
      ready: true,
      disposing: false,
    };
    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [loadedPlugin], getLoaded: () => loadedPlugin },
      pluginActiveInProject: () => true,
    });

    const session = await createSession(host, workspace, "Expert MCP E2E", "agent");
    const sessionProjects = new Map([[session.id, workspace]]);
    const activeTurns = new Map();
    const permissionRequests = [];
    let autoPermissionDecision = () => "deny";

    const { wireHost } = createHostRuntime({
      runtimeState: { host },
      dataDir: env.PI_DESKTOP_DATA_DIR,
      logger: { app: () => {}, child: () => {}, flushChild: () => {} },
      persistenceOutbox: { flush: async () => {} },
      activeToolCalls: new Map(),
      activeToolCallKey: (s, t) => `${s}:${t}`,
      sessionProjects,
      plugins: { getTools: () => [], drainToasts: () => [] },
      userMcp: { callTool: async () => null },
      expertServices: { instances, mcp },
      pluginActiveInProject: () => true,
      sendToRenderer: () => {},
      settleModeReturn: async () => false,
      emitAgentEvent: (envelope) => {
        if (envelope?.event?.type === "tool_permission_request") {
          const req = envelope.event.request;
          permissionRequests.push(req);
          const decision = autoPermissionDecision(req);
          if (decision) {
            void host.call("permissions.resolve", { requestId: req.requestId, decision });
          }
        }
      },
      togglePluginLauncher: async () => {},
      finishTurn: async () => {},
      finishApprovedExecution: async () => {},
      isTurnDispatchable: (sid, tid) => Boolean(tid) && activeTurns.get(sid) === tid,
      activeTurns,
      approvedExecutionIdsBySession: new Map(),
      claimedExecutionSessions: new Map(),
      importLegacyScheduled: async () => {},
      superviseRestart: async () => {},
      isQuitting: () => false,
      ensureSystemProxyRelay: async () => "http://127.0.0.1:0",
    });
    wireHost(host);

    const binding = { pluginId: PLUGIN_ID, expertId: EXPERT_ID, boundVersion: VERSION };
    const agentPayload = await prepareExpertForTurnLaunch({
      sessionId: session.id,
      binding,
      baseMode: "agent",
      projectPath: workspace,
      workspacePath: workspace,
      host,
      registry,
      instances,
      mcp,
    });
    const stdioWire = expertPrivateMcpToolWireName(PLUGIN_ID, EXPERT_ID, "local_stdio", "stdio_echo");
    const httpWire = expertPrivateMcpToolWireName(PLUGIN_ID, EXPERT_ID, "local_http", "http_ping");
    const auditorWire = expertPrivateMcpToolWireName(PLUGIN_ID, EXPERT_ID, "auditor_stdio", "audit_check");

    record(
      "2a. Agent launch discovers main stdio+http tools without ptcBinding",
      agentPayload.mainPrivateMcpTools?.map((t) => t.fullName).sort().join(",") === [httpWire, stdioWire].sort().join(",") &&
        agentPayload.mainPrivateMcpTools.every((t) => t.ptcBinding === undefined),
      JSON.stringify({
        expected: [httpWire, stdioWire].sort(),
        actual: agentPayload.mainPrivateMcpTools?.map((t) => ({ fullName: t.fullName, ptcBinding: t.ptcBinding })),
      }),
    );

    // -----------------------------------------------------------------------
    // 2. Host Core Permission (`ask` deny/approve + audit_log) & Plan Hard-Deny
    // -----------------------------------------------------------------------
    // 2b. ask -> deny
    await configureSession(host, session, "agent", "ask");
    const askTurnId = await beginTurn(host, session.id);
    activeTurns.set(session.id, askTurnId);
    permissionRequests.length = 0;
    autoPermissionDecision = () => "deny";
    const deniedRes = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: askTurnId,
      toolCallId: randomUUID(),
      toolName: stdioWire,
      args: { msg: "must-not-run" },
      mode: "agent",
      expertRole: "main",
    });
    record(
      "2b. permissionMode=ask emits exact approval reason and deny returns TOOL_DENIED",
      permissionRequests[0]?.reason === "Expert private MCP tool requires approval" &&
        deniedRes.ok === false &&
        deniedRes.denied === true &&
        deniedRes.errorCode === "TOOL_DENIED",
      `reason=${permissionRequests[0]?.reason} code=${deniedRes.errorCode}`,
    );

    // 2c. ask -> allow-once executes real stdio MCP server & records audit_log
    permissionRequests.length = 0;
    autoPermissionDecision = () => "allow-once";
    const approvedRes = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: askTurnId,
      toolCallId: randomUUID(),
      toolName: stdioWire,
      args: { msg: "approved-call" },
      mode: "agent",
      expertRole: "main",
    });
    const approvedBody = parseToolContent(approvedRes.content);
    spawnedPids.add(Number(approvedBody.pid));
    const auditRows = sqliteJson(
      dbPath,
      `SELECT payload_json FROM audit_log WHERE kind = 'tool_execute' AND session_id = '${session.id}' ORDER BY id DESC LIMIT 1;`,
    );
    const auditPayload = auditRows.length ? JSON.parse(auditRows[0].payload_json) : {};
    record(
      "2c. permissionMode=ask allow-once executes real stdio MCP server (callCount=1) and writes audit_log",
      approvedRes.ok === true &&
        approvedBody.tag === "local-stdio" &&
        approvedBody.callCount === 1 &&
        approvedBody.msg === "approved-call" &&
        auditPayload.toolName === stdioWire,
      `pid=${approvedBody.pid} callCount=${approvedBody.callCount} auditTool=${auditPayload.toolName}`,
    );
    await endTurn(host, askTurnId, "completed");
    activeTurns.delete(session.id);

    // 2d. auto on agent executes BOTH local stdio and HTTP URL MCP tools
    await configureSession(host, session, "agent", "auto");
    const autoTurnId = await beginTurn(host, session.id);
    activeTurns.set(session.id, autoTurnId);
    const autoStdio = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: autoTurnId,
      toolCallId: randomUUID(),
      toolName: stdioWire,
      args: { msg: "auto-stdio" },
      mode: "agent",
      expertRole: "main",
    });
    const autoHttp = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: autoTurnId,
      toolCallId: randomUUID(),
      toolName: httpWire,
      args: { value: "auto-http" },
      mode: "agent",
      expertRole: "main",
    });
    const autoHttpBody = parseToolContent(autoHttp.content);
    record(
      "2d. permissionMode=auto executes both local command MCP and HTTP URL MCP",
      autoStdio.ok === true &&
        parseToolContent(autoStdio.content).callCount === 2 &&
        autoHttp.ok === true &&
        autoHttpBody.tag === "local-http" &&
        autoHttpBody.xHeader === "ok-http",
      `httpCallCount=${autoHttpBody.callCount}`,
    );

    // 2e. Active Plan task HARD-DENIES expert_mcp_* even under auto + forged planSafeActions
    await host.call("task.enterPlan", { sessionId: session.id });
    const httpCallsBeforePlan = httpMcp.callCount();
    const planDenied = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: autoTurnId,
      toolCallId: randomUUID(),
      toolName: httpWire,
      args: { action: "read" },
      mode: "agent",
      declaredRisk: "low",
      planSafeActions: ["read"],
      expertRole: "main",
    });
    record(
      "2e. Active Plan task hard-denies expert_mcp_* with PLUGIN_DISABLED_IN_PLAN even under auto",
      planDenied.ok === false &&
        planDenied.errorCode === "PLUGIN_DISABLED_IN_PLAN" &&
        httpMcp.callCount() === httpCallsBeforePlan,
      `code=${planDenied.errorCode}`,
    );
    await host.call("task.exitPlan", { sessionId: session.id });
    await endTurn(host, autoTurnId, "completed");
    activeTurns.delete(session.id);

    // -----------------------------------------------------------------------
    // 3. PTC QuickJS Sandbox Projection + Warm Reuse + Subagent Role Isolation
    // -----------------------------------------------------------------------
    const ptcPayload = await prepareExpertForTurnLaunch({
      sessionId: session.id,
      binding,
      baseMode: "ptc",
      projectPath: workspace,
      workspacePath: workspace,
      host,
      registry,
      instances,
      mcp,
    });
    const ptcStdio = ptcPayload.mainPrivateMcpTools.find((t) => t.fullName === stdioWire);
    const ptcHttp = ptcPayload.mainPrivateMcpTools.find((t) => t.fullName === httpWire);
    const ptcAuditor = ptcPayload.roleGrants.auditor.mcpTools.find((t) => t.fullName === auditorWire);
    assert(ptcStdio?.ptcBinding && ptcHttp?.ptcBinding && ptcAuditor?.ptcBinding);
    record(
      "3a. Warm switch Agent -> PTC preserves generation and adds ptcBinding",
      ptcPayload.generation === agentPayload.generation &&
        ptcStdio.ptcBinding.includes(ptcPayload.generation),
      `generation=${ptcPayload.generation}`,
    );

    const shell = (await host.call("commandShells.list")).effective;
    sidecar = new AgentSidecar({
      launch: { command: process.execPath, cwd: workspace, env, args: [resolveSidecarEntry()] },
      onStderr: (chunk) => { if (process.env.DEBUG_HOST) process.stderr.write(chunk); },
    });
    sidecar.setHost(host);
    sidecar.onNotification((method, envelope) => {
      if (method !== "agent.event" || !currentTurn || envelope.turnId !== currentTurn.id) return;
      const { event } = envelope;
      if (event.type === "error") currentTurn.errors.push(event.error);
      if (event.type === "tool_start") currentTurn.calls.set(event.toolCallId, event);
      if (event.type === "tool_end") currentTurn.results.push({ ...event, start: currentTurn.calls.get(event.toolCallId) });
      if (event.type === "agent_end") currentTurn.done.resolve();
    });

    await configureSession(host, session, "ptc", "auto");
    const ptcTurnId = await beginTurn(host, session.id);
    activeTurns.set(session.id, ptcTurnId);
    const userMessageId = randomUUID();
    await host.call("session.appendMessage", {
      sessionId: session.id,
      turnId: ptcTurnId,
      message: { id: userMessageId, role: "user", content: "Run both Expert MCP tools via PTC.", createdAt: new Date().toISOString() },
    });

    currentTurn = {
      id: ptcTurnId,
      requests: [],
      calls: new Map(),
      results: [],
      errors: [],
      done: Promise.withResolvers(),
      replies: [
        { name: "ToolSearch", args: { query: stdioWire } },
        { name: "ToolSearch", args: { query: httpWire } },
        {
          name: "codemode",
          args: {
            code: `
              const stdioRes = await tools.${stdioWire}({ msg: "from-quickjs" });
              const httpRes = await tools.${httpWire}({ value: "from-quickjs-http" });
              return { stdioRes, httpRes };
            `,
          },
        },
      ],
    };
    const ptcTimer = setTimeout(() => currentTurn.done.reject(new Error(`PTC turn timed out: ${JSON.stringify(currentTurn.errors)}`)), 45_000);
    try {
      await sidecar.call("agent.prompt", {
        sessionId: session.id,
        turnId: ptcTurnId,
        userMessageId,
        content: "Run both Expert MCP tools via PTC.",
        mode: "ptc",
        provider,
        projectPath: workspace,
        commandShell: shell,
        thinkingLevel: "off",
        compactionSettings: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 },
        expert: ptcPayload,
      });
      await currentTurn.done.promise;
    } finally {
      clearTimeout(ptcTimer);
    }

    const modelToolNames = currentTurn.requests[0].tools.map((t) => t.function.name);
    const serializedRequests = JSON.stringify(currentTurn.requests);
    const codemodeEnd = currentTurn.results.find((r) => r.start?.toolName === "codemode");
    const nestedStdio = currentTurn.results.find((r) => r.start?.toolName === stdioWire);
    const nestedHttp = currentTurn.results.find((r) => r.start?.toolName === httpWire);
    record(
      "3b. PTC QuickJS executes real stdio + HTTP expert_mcp_* without leaking raw tools or ptcBinding to model",
      currentTurn.errors.length === 0 &&
        modelToolNames.includes("codemode") &&
        modelToolNames.includes("ToolSearch") &&
        !modelToolNames.includes(stdioWire) &&
        !modelToolNames.includes(httpWire) &&
        !serializedRequests.includes(ptcStdio.ptcBinding) &&
        !serializedRequests.includes(ptcHttp.ptcBinding) &&
        nestedStdio?.isError === false &&
        nestedHttp?.isError === false &&
        codemodeEnd?.isError === false,
      `nested=${[nestedStdio?.start?.toolName, nestedHttp?.start?.toolName].join(",")}`,
    );

    // 3c. Missing/stale ptcBinding in PTC mode -> TOOL_NOT_FOUND
    const missingBinding = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: ptcTurnId,
      toolCallId: randomUUID(),
      toolName: stdioWire,
      args: { msg: "missing" },
      mode: "ptc",
      expertRole: "main",
    });
    const staleBinding = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: ptcTurnId,
      toolCallId: randomUUID(),
      toolName: stdioWire,
      args: { msg: "stale" },
      mode: "ptc",
      ptcBinding: "expert_mcp:stale:binding",
      expertRole: "main",
    });
    record(
      "3c. Missing/stale ptcBinding in PTC mode returns TOOL_NOT_FOUND",
      missingBinding.errorCode === "TOOL_NOT_FOUND" && staleBinding.errorCode === "TOOL_NOT_FOUND",
      `missing=${missingBinding.errorCode} stale=${staleBinding.errorCode}`,
    );

    // 3d. Subagent role isolation (`main` / `ungranted` denied, `auditor` allowed)
    const auditorAsMain = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: ptcTurnId,
      toolCallId: randomUUID(),
      toolName: auditorWire,
      args: { msg: "denied-main" },
      mode: "ptc",
      ptcBinding: ptcAuditor.ptcBinding,
      expertRole: "main",
    });
    const auditorAsUngranted = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: ptcTurnId,
      toolCallId: randomUUID(),
      toolName: auditorWire,
      args: { msg: "denied-sub" },
      mode: "ptc",
      ptcBinding: ptcAuditor.ptcBinding,
      expertRole: "ungranted",
    });
    const auditorAllowed = await host.call("tools.execute", {
      sessionId: session.id,
      turnId: ptcTurnId,
      toolCallId: randomUUID(),
      toolName: auditorWire,
      args: { msg: "allowed-auditor" },
      mode: "ptc",
      ptcBinding: ptcAuditor.ptcBinding,
      expertRole: "auditor",
    });
    const auditorBody = parseToolContent(auditorAllowed.content);
    spawnedPids.add(Number(auditorBody.pid));
    record(
      "3d. Subagent role isolation denies main/ungranted (PERMISSION_DENIED) and allows auditor",
      auditorAsMain.errorCode === "PERMISSION_DENIED" &&
        auditorAsUngranted.errorCode === "PERMISSION_DENIED" &&
        auditorAllowed.ok === true &&
        auditorBody.tag === "auditor-stdio" &&
        auditorBody.msg === "allowed-auditor",
      `auditorPid=${auditorBody.pid}`,
    );

    await endTurn(host, ptcTurnId, "completed");
    activeTurns.delete(session.id);

    // -----------------------------------------------------------------------
    // 4. Teardown: deactivateSession + session.delete kills all child PIDs
    // -----------------------------------------------------------------------
    await instances.deactivateSession(session.id);
    await host.call("session.delete", { id: session.id });
    const exited = [];
    for (const pid of spawnedPids) {
      exited.push(await waitForPidExit(pid));
    }
    record(
      "4. deactivateSession + session.delete terminates all spawned stdio MCP PIDs",
      spawnedPids.size >= 2 && exited.every(Boolean) && mcp.getSessionTools(session.id) === undefined,
      `pids=[${[...spawnedPids].join(",")}]`,
    );

    console.log(`\nALL ${checks.length} CHECKS PASSED`);
  } finally {
    await instances.disposeAll().catch(() => undefined);
    await sidecar?.dispose().catch(() => undefined);
    await host.dispose().catch(() => undefined);
    for (const pid of spawnedPids) {
      if (isProcessAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
    httpMcp.server.closeAllConnections?.();
    llmServer.closeAllConnections?.();
    await new Promise((r) => httpMcp.server.close(() => r()));
    await new Promise((r) => llmServer.close(() => r()));
    if (!keepArtifacts) rmSync(runRoot, { recursive: true, force: true });
    else console.log(`Kept artifacts at ${runRoot}`);
  }
}

main().catch((err) => {
  console.error("\nE2E FAILED:", err);
  process.exit(1);
});
