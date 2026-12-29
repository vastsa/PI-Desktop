/**
 * Session Expert Private MCP Runtime Manager.
 *
 * Manages per-session Expert-private MCP servers across all 4 modes:
 * 1. Local stdio bare command on PATH (`node`, `npx`, `uvx`, `python3`, ...)
 * 2. Local stdio plugin-confined relative executable (`./mcp/server.mjs` + `realpathSync`)
 * 3. Local HTTP / legacy SSE URL (`http://127.0.0.1:<port>/mcp`, `http://localhost:<port>/sse`)
 * 4. Remote HTTP / legacy SSE URL (`https://<allowed-domain>/mcp`) gated by plugin `netGrant`
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import {
  isMetadataNetHost,
  isNetUrlAllowedWithGrant,
  MAX_PRIVATE_MCP_PER_EXPERT_VERSION,
  resolveMcpRefs,
  validateMcpServer,
  type PluginExpertPrivateMcpContrib,
  type PluginMcpServerContrib,
  type PluginNetEgressGrant,
} from "@pi-desktop/plugin-sdk";
import { expertPrivateMcpToolWireName, type ExpertPrivateMcpToolDescriptor } from "@pi-desktop/shared";
import type { Logger } from "../logger";
import { McpCallRegistry } from "../mcp-call-registry";
import { McpServerClient, resolveMcpCommand, type McpServerClientOptions } from "../plugin-mcp";

export type ExpertMcpClient = Pick<McpServerClient, "connect" | "callTool" | "close">;

export type ExpertMcpManagerDeps = {
  createClient?: (opts: McpServerClientOptions) => ExpertMcpClient;
  audit?: (entry: Record<string, unknown>) => void;
  logger?: Logger;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  discoveryTimeoutMs?: number;
};

export type ExpertMcpConnectInput = {
  sessionId: string;
  pluginId: string;
  expertId: string;
  version: string;
  generation: string;
  rootPath: string;
  servers: readonly PluginExpertPrivateMcpContrib[];
  roles?: Record<string, { mcp?: readonly string[] }>;
  localSubagents?: ReadonlyArray<{ name: string; mcp?: readonly string[]; roleGrant?: { mcp?: readonly string[] } }>;
  netGrant: PluginNetEgressGrant;
  settings: Record<string, unknown>;
};

export type ExpertMcpCallInput = {
  sessionId: string;
  toolName: string;
  role?: string;
  args: unknown;
  ptcBinding?: string;
  bound?: boolean;
  signal?: AbortSignal;
  beforeDispatch?: () => void;
};

export type ExpertMcpSessionSnapshot = {
  sessionId: string;
  pluginId: string;
  expertId: string;
  version: string;
  generation: string;
  mainTools: ExpertPrivateMcpToolDescriptor[];
  toolsByRole: Record<string, ExpertPrivateMcpToolDescriptor[]>;
  allTools: ExpertPrivateMcpToolDescriptor[];
};

type ToolEntry = {
  serverId: string;
  toolName: string;
  fullName: string;
  ptcBinding: string;
  descriptor: ExpertPrivateMcpToolDescriptor;
  allowedRoles: Set<string>;
  client: ExpertMcpClient;
};

type SessionMcpState = {
  sessionId: string;
  pluginId: string;
  generation: string;
  clients: ExpertMcpClient[];
  toolsByFullName: Map<string, ToolEntry>;
  snapshot: ExpertMcpSessionSnapshot;
};

function mcpError(code: string, message: string): Error & { code: string; errorCode: string } {
  return Object.assign(new Error(message), { code, errorCode: code });
}

/** Instance-generation PTC binding token anchored to one Expert private MCP tool. */
export function expertMcpToolPtcBinding(
  pluginId: string,
  expertId: string,
  version: string,
  generation: string,
  serverId: string,
  toolName: string,
): string {
  return `expert_mcp:${pluginId}:${expertId}:${version}:${generation}:${serverId}:${toolName}`;
}

function assertHttpUrlAllowed(url: string, netGrant: PluginNetEgressGrant): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw mcpError("INVALID_ARGUMENT", `Invalid Expert MCP URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw mcpError("PERMISSION_DENIED", `Unsupported Expert MCP URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw mcpError("INVALID_ARGUMENT", "Expert MCP URL must not contain embedded credentials");
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isMetadataNetHost(bareHost)) {
    throw mcpError("PERMISSION_DENIED", `Expert MCP URL targets blocked metadata host: ${bareHost}`);
  }
  if (!isNetUrlAllowedWithGrant(url, netGrant)) {
    throw mcpError("PERMISSION_DENIED", `Expert MCP URL is not allowed by plugin net grant: ${bareHost}`);
  }
}

function assertConfinedStdioCommand(rootPath: string, command: string): void {
  const resolved = resolveMcpCommand(rootPath, command, "confined");
  if (!/[\\/]/.test(command)) return;
  const realRoot = realpathSync(rootPath);
  const realTarget = realpathSync(resolved);
  const rel = relative(realRoot, realTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw mcpError("INVALID_ARGUMENT", `Expert MCP command escapes plugin root: ${command}`);
  }
  if (!statSync(realTarget).isFile()) {
    throw mcpError("INVALID_ARGUMENT", `Expert MCP command is not a file: ${command}`);
  }
}

function computeAllowedRolesByServer(
  declaredServerIds: readonly string[],
  roles: Record<string, { mcp?: readonly string[] }> | undefined,
  localSubagents: ExpertMcpConnectInput["localSubagents"],
): { allowedByServer: Map<string, Set<string>>; allRoleNames: Set<string> } {
  const declared = new Set(declaredServerIds);
  const allowedByServer = new Map<string, Set<string>>();
  for (const id of declared) allowedByServer.set(id, new Set<string>());

  const rolesMap = roles ?? {};
  const roleKeys = Object.keys(rolesMap);
  const allRoleNames = new Set<string>(["main"]);
  const grantRole = (roleName: string, serverIds: readonly string[] | undefined) => {
    allRoleNames.add(roleName);
    for (const serverId of serverIds ?? []) {
      if (declared.has(serverId)) allowedByServer.get(serverId)!.add(roleName);
    }
  };

  if (roleKeys.length === 0) grantRole("main", declaredServerIds);
  else if (Object.hasOwn(rolesMap, "main")) grantRole("main", rolesMap.main?.mcp);

  for (const roleName of roleKeys) {
    if (roleName !== "main" && Object.hasOwn(rolesMap, roleName)) grantRole(roleName, rolesMap[roleName]?.mcp);
  }
  for (const sub of localSubagents ?? []) {
    if (!sub?.name || sub.name === "main") continue;
    allRoleNames.add(sub.name);
    if (Object.hasOwn(rolesMap, sub.name)) grantRole(sub.name, rolesMap[sub.name]?.mcp);
    grantRole(sub.name, sub.mcp);
    grantRole(sub.name, sub.roleGrant?.mcp);
  }
  return { allowedByServer, allRoleNames };
}

function emptySnapshot(input: ExpertMcpConnectInput): ExpertMcpSessionSnapshot {
  return {
    sessionId: input.sessionId,
    pluginId: input.pluginId,
    expertId: input.expertId,
    version: input.version,
    generation: input.generation,
    mainTools: [],
    toolsByRole: { main: [] },
    allTools: [],
  };
}

function safeCloseClients(clients: readonly ExpertMcpClient[]): void {
  for (const client of clients) {
    try { client.close(); } catch { /* best-effort teardown */ }
  }
}

export function createExpertMcpManager(deps: ExpertMcpManagerDeps = {}) {
  const createClient = deps.createClient ?? ((opts: McpServerClientOptions) => new McpServerClient(opts));
  const calls = new McpCallRegistry();
  const sessions = new Map<string, SessionMcpState>();
  const inFlightClientsBySession = new Map<string, Set<ExpertMcpClient>>();
  const connectingPluginBySession = new Map<string, { pluginId: string; token: symbol }>();
  const sessionSeq = new Map<string, number>();

  const bumpSeq = (sessionId: string): number => {
    const next = (sessionSeq.get(sessionId) ?? 0) + 1;
    sessionSeq.set(sessionId, next);
    return next;
  };

  function closeInFlightClients(sessionId: string): void {
    const inFlight = inFlightClientsBySession.get(sessionId);
    if (!inFlight) return;
    inFlightClientsBySession.delete(sessionId);
    safeCloseClients([...inFlight]);
  }

  function warnSkipped(input: ExpertMcpConnectInput, serverId: string, errorCode: string, message: string): void {
    deps.audit?.({
      pluginId: input.pluginId, expertId: input.expertId, version: input.version,
      sessionId: input.sessionId, api: "expert.mcp.skipped", ok: false, serverId, errorCode, message, ts: Date.now(),
    });
    deps.logger?.app("plugin", "warn", "expert private MCP server skipped", {
      sessionId: input.sessionId, pluginId: input.pluginId,
      data: { expertId: input.expertId, serverId, errorCode, message },
    });
  }

  function closeForSession(sessionId: string, expectedGeneration?: string): void {
    const existing = sessions.get(sessionId);
    if (expectedGeneration && existing && existing.generation !== expectedGeneration) return;
    const isConnecting = connectingPluginBySession.has(sessionId);
    if (isConnecting) bumpSeq(sessionId);
    calls.cancelSession(sessionId);
    closeInFlightClients(sessionId);
    if (existing) {
      sessions.delete(sessionId);
      safeCloseClients(existing.clients);
    }
    if (!isConnecting && !sessions.has(sessionId)) {
      sessionSeq.delete(sessionId);
    }
  }

  function closeForPlugin(pluginId: string): void {
    for (const [sessionId, state] of [...sessions.entries()]) {
      if (state.pluginId === pluginId) closeForSession(sessionId);
    }
    for (const [sessionId, entry] of [...connectingPluginBySession.entries()]) {
      if (entry.pluginId === pluginId) {
        bumpSeq(sessionId);
        calls.cancelSession(sessionId);
        closeInFlightClients(sessionId);
      }
    }
  }

  function cancelSessionCalls(sessionId: string): void {
    calls.cancelSession(sessionId);
  }

  function dispose(): void {
    calls.cancelAll();
    for (const sessionId of [...sessions.keys()]) closeForSession(sessionId);
    for (const sessionId of [...inFlightClientsBySession.keys()]) closeInFlightClients(sessionId);
    for (const sessionId of [...connectingPluginBySession.keys()]) bumpSeq(sessionId);
    sessions.clear();
    inFlightClientsBySession.clear();
    connectingPluginBySession.clear();
    sessionSeq.clear();
  }

  function getSessionTools(sessionId: string): ExpertMcpSessionSnapshot | undefined {
    return sessions.get(sessionId)?.snapshot;
  }

  function hasTool(sessionId: string, toolName: string): boolean {
    return Boolean(sessions.get(sessionId)?.toolsByFullName.has(toolName));
  }

  async function connectForInstance(input: ExpertMcpConnectInput): Promise<ExpertMcpSessionSnapshot> {
    closeForSession(input.sessionId);
    const seq = bumpSeq(input.sessionId);
    const token = Symbol();
    connectingPluginBySession.set(input.sessionId, { pluginId: input.pluginId, token });
    try {
      return await connectForInstanceInner(input, seq);
    } finally {
      if (connectingPluginBySession.get(input.sessionId)?.token === token) {
        connectingPluginBySession.delete(input.sessionId);
        if (!sessions.has(input.sessionId)) sessionSeq.delete(input.sessionId);
      }
    }
  }

  async function connectForInstanceInner(input: ExpertMcpConnectInput, seq: number): Promise<ExpertMcpSessionSnapshot> {
    const declared = input.servers ?? [];
    if (declared.length > MAX_PRIVATE_MCP_PER_EXPERT_VERSION) {
      warnSkipped(input, "*", "LIMIT_EXCEEDED", `privateMcpServers exceeds cap of ${MAX_PRIVATE_MCP_PER_EXPERT_VERSION}`);
    }
    const capped = declared.slice(0, MAX_PRIVATE_MCP_PER_EXPERT_VERSION);
    const { allowedByServer, allRoleNames } = computeAllowedRolesByServer(
      capped.map((s) => s.id), input.roles, input.localSubagents,
    );

    const clients: ExpertMcpClient[] = [];
    const toolsByFullName = new Map<string, ToolEntry>();
    const toolsByRole: Record<string, ExpertPrivateMcpToolDescriptor[]> = {};
    for (const roleName of allRoleNames) toolsByRole[roleName] = [];
    const allTools: ExpertPrivateMcpToolDescriptor[] = [];
    const seenServerIds = new Set<string>();
    const prepared: Array<{ server: PluginMcpServerContrib; client: ExpertMcpClient }> = [];

    for (const rawServer of capped) {
      if (sessionSeq.get(input.sessionId) !== seq) {
        safeCloseClients(prepared.map((p) => p.client));
        return emptySnapshot(input);
      }
      const rawId = typeof rawServer?.id === "string" ? rawServer.id : "";
      const validated = validateMcpServer(rawServer);
      if (!validated.ok) {
        warnSkipped(input, rawId, "PLUGIN_INVALID", validated.error);
        continue;
      }
      const server = validated.server;
      if (seenServerIds.has(server.id)) {
        warnSkipped(input, server.id, "PLUGIN_INVALID", `Duplicate private MCP server id "${server.id}"`);
        continue;
      }
      seenServerIds.add(server.id);

      try {
        if (server.transport === "stdio") {
          const command = String(server.command ?? "").trim();
          if (command.includes("\0") || server.args?.some((a) => a.includes("\0"))) {
            throw mcpError("INVALID_ARGUMENT", "Expert MCP stdio command/args must not contain NUL bytes");
          }
          assertConfinedStdioCommand(input.rootPath, command);
        } else {
          const url = String(server.url ?? "").trim();
          if (url.includes("\0")) throw mcpError("INVALID_ARGUMENT", "Expert MCP URL must not contain NUL bytes");
          assertHttpUrlAllowed(url, input.netGrant);
        }
      } catch (error) {
        const errObj = error as { code?: string; message?: string };
        warnSkipped(input, server.id, errObj?.code ?? "INVALID_ARGUMENT", errObj?.message ?? String(error));
        continue;
      }

      const mode = server.transport === "stdio" ? "env" : "headers";
      const refs = resolveMcpRefs(server.transport === "stdio" ? server.env : server.headers, input.settings ?? {}, mode);
      if (!refs.ok) {
        warnSkipped(input, server.id, "CONFIG_MISSING", refs.error);
        continue;
      }

      const client = createClient({
        pluginId: input.pluginId,
        rootPath: input.rootPath,
        commandPolicy: "confined",
        server,
        values: refs.values,
        audit: deps.audit,
        auditScope: "expert.mcp",
        ...(deps.connectTimeoutMs !== undefined ? { connectTimeoutMs: deps.connectTimeoutMs } : {}),
        ...(deps.callTimeoutMs !== undefined ? { callTimeoutMs: deps.callTimeoutMs } : {}),
        ...(deps.discoveryTimeoutMs !== undefined ? { discoveryTimeoutMs: deps.discoveryTimeoutMs } : {}),
        ...(server.transport === "http"
          ? { assertUrlAllowed: (redirectUrl: string) => assertHttpUrlAllowed(redirectUrl, input.netGrant) }
          : {}),
      });
      prepared.push({ server, client });
    }

    if (prepared.length > 0) {
      let inFlight = inFlightClientsBySession.get(input.sessionId);
      if (!inFlight) {
        inFlight = new Set<ExpertMcpClient>();
        inFlightClientsBySession.set(input.sessionId, inFlight);
      }
      for (const { client } of prepared) inFlight.add(client);
    }

    const connectResults = await Promise.allSettled(
      prepared.map(async ({ server, client }) => {
        try {
          return await client.connect();
        } catch (error) {
          safeCloseClients([client]);
          throw { serverId: server.id, error };
        } finally {
          const cur = inFlightClientsBySession.get(input.sessionId);
          if (cur) {
            cur.delete(client);
            if (cur.size === 0) inFlightClientsBySession.delete(input.sessionId);
          }
        }
      }),
    );

    if (sessionSeq.get(input.sessionId) !== seq) {
      safeCloseClients(prepared.map((p) => p.client));
      return emptySnapshot(input);
    }

    for (let i = 0; i < prepared.length; i += 1) {
      const { server, client } = prepared[i]!;
      const outcome = connectResults[i]!;
      if (outcome.status === "rejected") {
        const err = (outcome.reason as { error?: { code?: string; message?: string } })?.error ?? outcome.reason;
        const errObj = err as { code?: string; message?: string };
        warnSkipped(input, server.id, errObj?.code ?? "MCP_CONNECT_FAILED", errObj?.message ?? String(err));
        continue;
      }

      clients.push(client);
      const discovered = outcome.value;
      const allowedRoles = allowedByServer.get(server.id) ?? new Set<string>();
      for (const tool of discovered ?? []) {
        const toolName = typeof tool?.name === "string" ? tool.name.trim() : "";
        if (!toolName) continue;
        const fullName = expertPrivateMcpToolWireName(input.pluginId, input.expertId, server.id, toolName);
        if (toolsByFullName.has(fullName)) {
          warnSkipped(input, server.id, "CONFLICT", `Duplicate expert MCP wire tool name "${fullName}"`);
          continue;
        }
        const ptcBinding = expertMcpToolPtcBinding(
          input.pluginId, input.expertId, input.version, input.generation, server.id, toolName,
        );
        const descriptor: ExpertPrivateMcpToolDescriptor = {
          serverId: server.id,
          toolName,
          fullName,
          description: tool.description ?? `${server.label ?? server.id} tool "${toolName}" (Expert MCP)`,
          schema: tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
            ? (tool.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} },
          ptcBinding,
          expertPrivateMcp: true,
        };
        toolsByFullName.set(fullName, { serverId: server.id, toolName, fullName, ptcBinding, descriptor, allowedRoles, client });
        allTools.push(descriptor);
        for (const roleName of allowedRoles) {
          if (!Object.hasOwn(toolsByRole, roleName)) toolsByRole[roleName] = [];
          toolsByRole[roleName].push(descriptor);
        }
      }
    }

    const snapshot: ExpertMcpSessionSnapshot = {
      sessionId: input.sessionId,
      pluginId: input.pluginId,
      expertId: input.expertId,
      version: input.version,
      generation: input.generation,
      mainTools: toolsByRole.main ?? [],
      toolsByRole,
      allTools,
    };
    if (sessionSeq.get(input.sessionId) !== seq) {
      safeCloseClients(clients);
      return emptySnapshot(input);
    }
    sessions.set(input.sessionId, {
      sessionId: input.sessionId, pluginId: input.pluginId, generation: input.generation,
      clients, toolsByFullName, snapshot,
    });
    return snapshot;
  }

  async function callTool(input: ExpertMcpCallInput): Promise<unknown> {
    const entry = sessions.get(input.sessionId)?.toolsByFullName.get(input.toolName);
    if (!entry || entry.fullName !== input.toolName) {
      throw mcpError("TOOL_NOT_FOUND", `Expert private MCP tool not found: ${input.toolName}`);
    }
    if (input.bound && !input.ptcBinding) {
      throw mcpError("TOOL_NOT_FOUND", `Missing PTC binding for expert MCP tool: ${input.toolName}`);
    }
    if (input.ptcBinding !== undefined && input.ptcBinding !== entry.ptcBinding) {
      throw mcpError("TOOL_NOT_FOUND", `Stale or invalid PTC binding for expert MCP tool: ${input.toolName}`);
    }
    const roleName = input.role?.trim() || "main";
    if (!entry.allowedRoles.has(roleName)) {
      throw mcpError("PERMISSION_DENIED", `Role "${roleName}" is not granted Expert private MCP server "${entry.serverId}"`);
    }
    input.beforeDispatch?.();
    return calls.run(
      input.sessionId,
      (callSignal) =>
        input.beforeDispatch
          ? entry.client.callTool(entry.toolName, input.args ?? {}, callSignal, input.beforeDispatch)
          : entry.client.callTool(entry.toolName, input.args ?? {}, callSignal),
      input.signal,
    );
  }

  return {
    connectForInstance,
    callTool,
    getSessionTools,
    hasTool,
    cancelSessionCalls,
    closeForSession,
    closeForPlugin,
    dispose,
  };
}

export type ExpertMcpManager = ReturnType<typeof createExpertMcpManager>;
