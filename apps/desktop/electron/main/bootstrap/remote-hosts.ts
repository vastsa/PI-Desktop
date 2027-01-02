/**
 * Paired RACP-WS Host lifecycle. Persistence stays in the encrypted registry;
 * every Host connects directly over RACP-WS (Noise encrypted channel or
 * loopback) with multi-endpoint failover and automatic reconnect.
 */
import {
  IPC,
  type RacpEventEnvelope, type RacpItemSummary, type RacpProjectSummary, type RacpSession,
  type RemoteHostCreateSessionRequest, type RemoteHostSummary, type RemoteHostBrowseProjectsResult,
  type RemoteHostConnectionStatus, type RemoteHostUpdateRequest, type SessionSummary,
  type CommandShellOption, isCommandShellOption,
  type WorkspaceFilesRequest,
  type WorkspacePluginFilesRequest,
} from "@pi-desktop/shared";
import { wsClientTransport } from "@pi-desktop/racp";
import { RacpError, noiseTransport } from "@pi-desktop/racp-client";
import type { HostRpcPort } from "@pi-desktop/agent-host";
import type { BackendRouter } from "../remote/backend-router.js";
import { makeRemoteSessionId, parseRemoteSessionId } from "../remote/backend-router.js";
import { createRacpRemoteHostClient, type RacpRemoteHostClient } from "../remote/racp-remote-host-client.js";
import { createRemoteHostConnection, type RemoteHostConnection } from "../remote/remote-host-connection.js";
import { createRemoteHostRegistry, type EncryptionPort, type RemoteHostRecord, type RemoteHostRegistry } from "../remote/remote-host-registry.js";
import { deviceIdOf, endpointsOf, isLegacySshRecord, noiseMetadataOf, parseEndpointInput, serverMetadataOf, transportOf } from "../remote/remote-host-metadata.js";
import { createRemoteSessionCatalog } from "../remote/remote-session-catalog.js";
import { workspaceExecutionError } from "../remote/remote-workspace-outcome.js";

export { isLegacySshRecord, noiseMetadataOf, transportOf } from "../remote/remote-host-metadata.js";
export type { RemoteHostSummary };

export type RemoteHostAdapterFactory = (record: RemoteHostRecord) => RacpRemoteHostClient;
export type RemoteWorkspaceToolInput = {
  hostKey: string; path: string; sessionId: string; turnId: string;
  toolCallId: string; toolName: string; args: unknown; timeoutMs?: number;
  expectedCommandShellId?: string; expectedCommandShellDialect?: string;
};
export type BootRemoteHostsOptions = {
  dataDir: string;
  encryption: EncryptionPort;
  router: BackendRouter;
  emit: (channel: string, payload: unknown) => void;
  clientInfo: { name: string; version: string };
  getLocalHost?: () => HostRpcPort | null;
  buildAdapter?: RemoteHostAdapterFactory;
  log?: (level: "info" | "warn" | "error", message: string, data?: unknown) => void;
};
export type RemoteLiveSessionSummary = Pick<RacpSession, "id" | "title" | "mode" | "permissionMode" | "status" | "activeTurnId" | "workspaceLabel"> & {
  source: "remote"; hostKey: string; hostLabel: string;
};
export interface RemoteHostsBoot {
  open(): Promise<number>;
  listSessions(): Promise<RemoteLiveSessionSummary[]>;
  readHistory(sessionId: string, limit: number): Promise<RacpItemSummary[]>;
  subscribeSession(sessionId: string, listener: (envelope: RacpEventEnvelope) => void): (() => void) | null;
  closeAll(): Promise<void>;
  /** The computer woke up: check every open Host now. */
  wake(): void;
  list(): Promise<RemoteHostSummary[]>;
  addHost(record: RemoteHostRecord): Promise<RemoteHostSummary>;
  updateHost(request: RemoteHostUpdateRequest): Promise<RemoteHostSummary>;
  reconnectHost(hostKey: string): Promise<RemoteHostSummary>;
  ensureReady(hostKey: string): Promise<RemoteHostSummary>;
  removeHost(hostKey: string): Promise<void>;
  sessionSummaries(): SessionSummary[];
  sessions(hostKey: string): Promise<SessionSummary[]>;
  projects(hostKey: string): Promise<RacpProjectSummary[]>;
  browseProjects(hostKey: string, path?: string): Promise<RemoteHostBrowseProjectsResult>;
  registerProject(hostKey: string, path: string): Promise<RacpProjectSummary & { path?: string }>;
  createSession(request: RemoteHostCreateSessionRequest): Promise<SessionSummary>;
  executeWorkspaceTool(request: RemoteWorkspaceToolInput): Promise<unknown>;
  abortWorkspaceTool(request: { hostKey: string; sessionId: string; toolCallId: string }): Promise<void>;
  workspaceCommandShell(hostKey: string): Promise<CommandShellOption>;
  workspaceFiles(hostKey: string, input: WorkspaceFilesRequest): Promise<unknown>;
  workspacePluginFiles(hostKey: string, input: WorkspacePluginFilesRequest): Promise<unknown>;
  readonly registry: RemoteHostRegistry;
}
let activeRemoteHostsBoot: RemoteHostsBoot | null = null;
export function setActiveRemoteHostsBoot(boot: RemoteHostsBoot | null): void { activeRemoteHostsBoot = boot; }
export function getActiveRemoteHostsBoot(): RemoteHostsBoot | null { return activeRemoteHostsBoot; }

type OpenHost = {
  hostKey: string; label: string; url: string;
  adapter: RacpRemoteHostClient; connection: RemoteHostConnection;
};

function unavailable(): Error {
  return Object.assign(new Error("remote host is unavailable"), { errorCode: "AGENT_UNAVAILABLE" });
}

function legacySshUnavailable(): Error {
  return Object.assign(
    new Error("SSH remote hosts were replaced by direct RACP-WS pairing; pair this host again with a pairing code"),
    { errorCode: "HOST_AUTH_FAILED", retriable: false },
  );
}

function requiresUserAction(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const fields = error as { errorCode?: string; code?: string };
  return ["HOST_AUTH_FAILED", "REMOTE_AUTH_FAILED", "PROTOCOL_MISMATCH", "CAPABILITY_UNAVAILABLE"]
    .includes(fields.errorCode ?? fields.code ?? "");
}

export function createRemoteHostsBoot(options: BootRemoteHostsOptions): RemoteHostsBoot {
  const log = options.log ?? (() => undefined);
  const registry = createRemoteHostRegistry({ dataDir: options.dataDir, encryption: options.encryption, log });
  const opened = new Map<string, OpenHost>();
  const actionRequired = new Set<string>();
  const openingHosts = new Set<OpenHost>();
  const hostClosings = new WeakMap<OpenHost, Promise<void>>();
  const operations = new Map<string, Promise<unknown>>();
  const readiness = new Map<string, Promise<RemoteHostSummary>>();
  let closed = false;
  let opening: Promise<number> | undefined;
  let closing: Promise<void> | undefined;

  const assertOpen = () => { if (closed) throw unavailable(); };
  const connectedHost = (key: string) => {
    const host = opened.get(key);
    return host?.adapter.state() === "connected" ? host : undefined;
  };
  const catalog = createRemoteSessionCatalog({
    getHost: (key) => {
      const host = connectedHost(key);
      return host ? { hostKey: key, label: host.label, client: host.adapter.client, connection: host.connection } : undefined;
    },
  });
  const changed = () => options.emit(IPC.event.sessionsChanged, { reason: "remote.host.changed" });
  const refresh = async (key: string) => {
    try { await catalog.sessions(key); }
    catch (error) { log("warn", `remote host ${key} session refresh failed`, { error: String(error) }); }
    if (!closed) changed();
  };

  function serial<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = operations.get(key);
    const task = (async () => {
      if (previous) await previous.catch(() => undefined);
      assertOpen();
      return action();
    })();
    operations.set(key, task);
    void task.finally(() => { if (operations.get(key) === task) operations.delete(key); }).catch(() => undefined);
    return task;
  }

  async function rememberReachedEndpoint(hostKey: string, reachedUrl: string): Promise<void> {
    const records = await registry.list();
    const found = records.find((item) => item.hostKey === hostKey);
    if (!found || found.url === reachedUrl) return;
    const nextEndpoints = [reachedUrl, ...endpointsOf(found).filter((url) => url !== reachedUrl)].slice(0, 8);
    await registry.upsert({
      ...found,
      url: reachedUrl,
      metadata: { ...(found.metadata ?? {}), transport: "direct", endpoints: nextEndpoints },
    }).catch((error) => log("warn", "failed to persist reached endpoint", { hostKey, error: String(error) }));
  }

  async function rememberServerMetadata(hostKey: string, server: { version?: string; kind?: string } | undefined): Promise<void> {
    const version = server?.version?.trim();
    const kind = server?.kind?.trim();
    if (!version && !kind) return;
    const found = (await registry.list()).find((item) => item.hostKey === hostKey);
    if (!found) return;
    const prev = serverMetadataOf(found);
    if ((version ?? prev.serverVersion) === prev.serverVersion && (kind ?? prev.serverKind) === prev.serverKind) return;
    await registry.upsert({
      ...found,
      metadata: {
        ...(found.metadata ?? {}),
        ...(version ? { lastServerVersion: version } : {}),
        ...(kind ? { lastServerKind: kind } : {}),
      },
    }).catch((error) => log("warn", "failed to persist remote server metadata", { hostKey, error: String(error) }));
  }

  const buildAdapter = options.buildAdapter ?? ((record: RemoteHostRecord) => {
    let endpoints = endpointsOf(record);
    const noise = noiseMetadataOf(record);
    return createRacpRemoteHostClient({
      transport: async () => {
        assertOpen();
        let failure: unknown = new RacpError("REMOTE_CONNECTION_FAILED", "no address", { retriable: true });
        for (const url of [...endpoints]) {
          try {
            const transport = noise
              ? await noiseTransport({ url, ...noise, token: record.deviceToken })()
              : await wsClientTransport({ url, token: record.deviceToken })();
            if (url !== endpoints[0]) {
              endpoints = [url, ...endpoints.filter((entry) => entry !== url)];
              const live = opened.get(record.hostKey);
              if (live) live.url = url;
              void rememberReachedEndpoint(record.hostKey, url);
            }
            return transport;
          } catch (error) {
            if (!(failure instanceof RacpError) || failure.retriable) failure = error;
          }
        }
        throw failure;
      },
      expectedHostId: noise?.hostId,
      onStateChange: () => { if (!closed) changed(); },
      clientInfo: options.clientInfo,
      reconnect: { enabled: true, baseDelayMs: 500, maxDelayMs: 60_000 },
      log,
    });
  });

  function closeHost(host: OpenHost): Promise<void> {
    const existing = hostClosings.get(host);
    if (existing) return existing;
    const task = Promise.all([
      host.connection.close().catch((error: unknown) => log("warn", "remote connection close failed", { error: String(error) })),
      host.adapter.close().catch((error: unknown) => log("warn", "remote adapter close failed", { error: String(error) })),
    ]).then(() => undefined);
    hostClosings.set(host, task);
    return task;
  }

  async function closeLive(key: string): Promise<void> {
    const host = opened.get(key);
    opened.delete(key);
    if (host) await closeHost(host);
  }

  async function openHost(record: RemoteHostRecord): Promise<OpenHost> {
    assertOpen();
    if (isLegacySshRecord(record)) {
      actionRequired.add(record.hostKey);
      throw legacySshUnavailable();
    }
    const adapter = buildAdapter(record);
    const connection = createRemoteHostConnection({
      hostKey: record.hostKey,
      hostLabel: record.label,
      client: adapter.client,
      router: options.router,
      emit: (channel, payload) => {
        if (closed) return;
        if (channel === IPC.event.sessionsChanged) void refresh(record.hostKey);
        else options.emit(channel, payload);
      },
      log,
    });
    const live = { hostKey: record.hostKey, label: record.label, adapter, connection, url: record.url };
    openingHosts.add(live);
    try {
      assertOpen();
      actionRequired.delete(record.hostKey);
      opened.set(record.hostKey, live);
      await adapter.connect();
      assertOpen();
      await rememberServerMetadata(record.hostKey, adapter.initialized?.()?.server);
      assertOpen();
      await connection.open();
      assertOpen();
      opened.set(record.hostKey, live);
      await refresh(record.hostKey);
      assertOpen();
      return live;
    } catch (error) {
      if (requiresUserAction(error)) actionRequired.add(record.hostKey);
      if (opened.get(record.hostKey) === live) opened.delete(record.hostKey);
      await closeHost(live);
      throw error;
    } finally {
      openingHosts.delete(live);
    }
  }

  function summaryOf(record: RemoteHostRecord): RemoteHostSummary {
    const legacySsh = isLegacySshRecord(record);
    const live = opened.get(record.hostKey);
    const state = live?.adapter.state();
    const status: RemoteHostConnectionStatus = legacySsh
      ? "action-required"
      : state === "connected" || state === "connecting" || state === "reconnecting"
        ? state
        : state === "error" || actionRequired.has(record.hostKey)
          ? "action-required"
          : "disconnected";
    const init = live?.adapter.initialized?.();
    const saved = serverMetadataOf(record);
    const serverVersion = init?.server.version ?? saved.serverVersion;
    const serverKind = init?.server.kind ?? saved.serverKind;
    return {
      hostKey: record.hostKey,
      label: record.label,
      url: live?.url ?? record.url,
      connected: status === "connected",
      status,
      transport: transportOf(record),
      endpoints: endpointsOf(record),
      ...(serverVersion ? { serverVersion } : {}),
      ...(serverKind ? { serverKind } : {}),
      ...(init?.principal.roles?.length ? { roles: [...init.principal.roles] } : {}),
      ...(legacySsh ? { legacySsh: true } : {}),
    };
  }

  async function addRecord(record: RemoteHostRecord): Promise<RemoteHostSummary> {
    assertOpen();
    await registry.upsert(record);
    await closeLive(record.hostKey);
    try { await openHost(record); }
    catch (error) {
      if (closed) throw error;
      log("warn", `remote host ${record.hostKey} paired but failed to open`, { error: String(error) });
    }
    return summaryOf(record);
  }

  const ensureReady = (key: string): Promise<RemoteHostSummary> => {
    const pending = readiness.get(key);
    if (pending) return pending;
    const task = serial(key, async () => {
      const record = (await registry.list()).find((item) => item.hostKey === key);
      assertOpen();
      if (!record) throw unavailable();
      if (!connectedHost(key)) {
        await closeLive(key);
        assertOpen();
        await openHost(record);
      }
      return summaryOf(record);
    });
    readiness.set(key, task);
    void task.finally(() => { if (readiness.get(key) === task) readiness.delete(key); }).catch(() => undefined);
    return task;
  };

  return {
    registry,
    ensureReady,
    open() {
      if (opening) return opening;
      opening = (async () => {
        assertOpen();
        const records = await registry.list();
        assertOpen();
        let successes = 0;
        for (const record of records) {
          if (closed) break;
          if (isLegacySshRecord(record)) {
            actionRequired.add(record.hostKey);
            continue;
          }
          try {
            await serial(record.hostKey, async () => {
              if (!opened.has(record.hostKey)) await openHost(record);
            });
            successes++;
          } catch (error) {
            if (closed) throw error;
            log("warn", `remote host ${record.hostKey} failed to open; leaving it disconnected`, { error: String(error) });
          }
        }
        return successes;
      })();
      return opening;
    },
    closeAll() {
      if (closing) return closing;
      closed = true;
      const hosts = new Set([...opened.values(), ...openingHosts]);
      opened.clear();
      closing = (async () => {
        const cleanup = [...hosts].map(closeHost);
        await Promise.allSettled([...cleanup, ...operations.values()]);
      })();
      return closing;
    },
    async list() { return (await registry.list()).map(summaryOf); },
    wake() { for (const host of opened.values()) host.adapter.wake?.(); },
    sessionSummaries: () => catalog.summaries(),
    sessions: catalog.sessions,
    projects: catalog.projects,
    async browseProjects(hostKey, path) {
      await ensureReady(hostKey);
      return catalog.browseProjects(hostKey, path);
    },
    async registerProject(hostKey, path) {
      await ensureReady(hostKey);
      return catalog.registerProject(hostKey, path);
    },
    async workspaceFiles(hostKey, input) {
      await ensureReady(hostKey);
      const host = connectedHost(hostKey);
      if (!host) throw unavailable();
      const result = await host.adapter.client.request("workspace/files", input);
      if (connectedHost(hostKey) !== host) throw unavailable();
      return result;
    },
    async workspacePluginFiles(hostKey, input) {
      await ensureReady(hostKey);
      const host = connectedHost(hostKey);
      if (!host) throw unavailable();
      const result = await host.adapter.client.request("workspace/pluginFiles", input);
      if (connectedHost(hostKey) !== host) throw unavailable();
      return result;
    },
    async workspaceCommandShell(hostKey) {
      await ensureReady(hostKey);
      const host = connectedHost(hostKey);
      if (!host) throw unavailable();
      const { shell } = await host.adapter.client.request<{ shell: unknown }>("workspace/toolShell", {});
      if (connectedHost(hostKey) !== host) throw unavailable();
      if (!isCommandShellOption(shell) || !shell.available) {
        throw Object.assign(new Error("remote command shell unavailable"), { errorCode: "COMMAND_SHELL_INVALID" });
      }
      return shell;
    },
    async executeWorkspaceTool(input) {
      const host = connectedHost(input.hostKey);
      if (!host) throw unavailable();
      const { hostKey: _hostKey, ...request } = input;
      if (!request.path.startsWith("/") || request.path.includes("\0")
        || !["Read", "Glob", "Grep", "Write", "Edit", "Bash"].includes(request.toolName)) {
        throw Object.assign(new Error("invalid remote workspace tool"), { errorCode: "INVALID_ARGUMENT" });
      }
      const timeoutMs = input.timeoutMs ?? 60_000;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 21_600_000) {
        throw Object.assign(new Error("invalid remote tool timeout"), { errorCode: "INVALID_ARGUMENT" });
      }
      try {
        const result = await host.adapter.client.request("workspace/toolExecute", request, timeoutMs + 15_000);
        if (connectedHost(input.hostKey) !== host) throw unavailable();
        if (!result || typeof result !== "object" || !("ok" in result)
          || typeof result.ok !== "boolean" || !("content" in result)) {
          throw Object.assign(new Error("remote host returned an invalid tool result"), { errorCode: "INVALID_ARGUMENT" });
        }
        return result;
      } catch (error) {
        if (connectedHost(input.hostKey) === host) {
          try {
            await host.adapter.client.request("workspace/toolAbort", {
              sessionId: input.sessionId, toolCallId: input.toolCallId,
            });
          } catch (abortError) { log("warn", "remote tool abort failed", { error: String(abortError) }); }
        }
        throw workspaceExecutionError(input.toolName, error);
      }
    },
    async abortWorkspaceTool(input) {
      const host = connectedHost(input.hostKey);
      if (!host) throw unavailable();
      await host.adapter.client.request("workspace/toolAbort", {
        sessionId: input.sessionId, toolCallId: input.toolCallId,
      });
    },
    async createSession(input) {
      await ensureReady(input.hostKey);
      const session = await catalog.createSession(input);
      changed();
      return session;
    },
    addHost: (record) => serial(record.hostKey, () => addRecord(record)),
    updateHost: (request) => serial(request.hostKey, async () => {
      const record = (await registry.list()).find((item) => item.hostKey === request.hostKey);
      if (!record) throw unavailable();
      const nextLabel = request.label !== undefined ? request.label.trim() : record.label;
      if (!nextLabel || nextLabel.length > 80) {
        throw Object.assign(new Error("invalid label"), { errorCode: "INVALID_ARGUMENT", field: "label" });
      }
      let nextUrl = record.url;
      let nextEndpoints = endpointsOf(record);
      let endpointChanged = false;
      if (request.endpoint !== undefined) {
        const parsed = parseEndpointInput(request.endpoint);
        if (!parsed) {
          throw Object.assign(new Error("invalid endpoint address"), { errorCode: "INVALID_ARGUMENT", field: "endpoint" });
        }
        endpointChanged = parsed !== record.url;
        nextUrl = parsed;
        nextEndpoints = [parsed, ...nextEndpoints.filter((entry) => entry !== parsed)].slice(0, 8);
      }
      const updated: RemoteHostRecord = {
        ...record,
        label: nextLabel,
        url: nextUrl,
        metadata: {
          ...(record.metadata ?? {}),
          ...(isLegacySshRecord(record) ? {} : { transport: "direct", endpoints: nextEndpoints }),
        },
      };
      await registry.upsert(updated);
      const live = opened.get(record.hostKey);
      if (live) live.label = nextLabel;
      if (endpointChanged && !isLegacySshRecord(updated)) {
        await closeLive(record.hostKey);
        try { await openHost(updated); }
        catch (error) {
          if (closed) throw error;
          log("warn", `remote host ${record.hostKey} updated endpoint but failed to open`, { error: String(error) });
        }
      } else {
        changed();
      }
      return summaryOf(updated);
    }),
    reconnectHost: (key) => serial(key, async () => {
      const record = (await registry.list()).find((item) => item.hostKey === key);
      if (!record) throw unavailable();
      await closeLive(key);
      await openHost(record);
      return summaryOf(record);
    }),
    removeHost: (key) => serial(key, async () => {
      const record = (await registry.list()).find((item) => item.hostKey === key);
      const live = connectedHost(key);
      const deviceId = record ? deviceIdOf(record) : null;
      if (live && deviceId && live.adapter.supports?.("device/revoke")) {
        await live.adapter.client.request("device/revoke", { deviceId }, 5_000).catch(() => undefined);
      }
      await closeLive(key);
      await registry.remove(key);
      actionRequired.delete(key);
      catalog.forget(key);
      changed();
    }),
    async listSessions() {
      const results = await Promise.all([...opened.values()].map(async (host) => {
        if (!connectedHost(host.hostKey)) return [];
        try {
          const result = await host.adapter.client.request<{ sessions: RacpSession[] }>("session/list");
          if (connectedHost(host.hostKey) !== host) return [];
          return result.sessions.map((session): RemoteLiveSessionSummary => ({
            id: makeRemoteSessionId(host.hostKey, session.id), title: session.title,
            mode: session.mode, permissionMode: session.permissionMode, status: session.status,
            ...(session.activeTurnId ? { activeTurnId: session.activeTurnId } : {}),
            ...(session.workspaceLabel ? { workspaceLabel: session.workspaceLabel } : {}),
            source: "remote", hostKey: host.hostKey, hostLabel: host.label,
          }));
        } catch (error) {
          log("warn", `remote host ${host.hostKey} session list failed`, { error: String(error) });
          return [];
        }
      }));
      return results.flat();
    },
    async readHistory(sessionId, limit) {
      const parsed = parseRemoteSessionId(sessionId);
      const host = parsed ? connectedHost(parsed.hostKey) : undefined;
      if (!parsed || !host) throw Object.assign(new Error("Remote session is unavailable"), { errorCode: "LIVE_WORK_SESSION_UNAVAILABLE" });
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 24) throw Object.assign(new Error("Remote history limit is invalid"), { errorCode: "INVALID_ARGUMENT" });
      const result = await host.adapter.client.request<{ items?: RacpItemSummary[] }>("session/history", { sessionId: parsed.hostSessionId, limit });
      return result.items ?? [];
    },
    subscribeSession(sessionId, listener) {
      const parsed = parseRemoteSessionId(sessionId);
      const host = parsed ? connectedHost(parsed.hostKey) : undefined;
      if (!parsed || !host) return null;
      return host.adapter.client.subscribe((envelope) => {
        if (envelope.scope === "session" && envelope.sessionId === parsed.hostSessionId) listener(envelope);
      });
    },
  };
}
