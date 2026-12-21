import { once } from "node:events";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  isActiveInProject,
  type McpServerRecord,
  type McpServerStatus,
} from "@pi-desktop/shared";
import { userMcpToolName } from "@pi-desktop/plugin-sdk";
import type { McpServerClient, McpTool } from "./plugin-mcp";
import { McpCallRegistry, waitForMcpConnection } from "./mcp-call-registry.ts";
import { McpHttpSessionExpiredError } from "./mcp-http-transport.ts";

/**
 * MCP servers the user configured directly, with no plugin around them.
 *
 * host-core owns the records; this runtime owns the processes and sockets. A
 * server is connected the first time a session that can see it is assembled.
 * Stdio clients are cached per workspace, so another session in the same
 * project reuses the process while a different project gets its own cwd.
 * Editing or disabling a server drops all of its connections. Previously
 * discovered names survive transport loss as routing hints, never as
 * permission to call a tool absent from the new handshake.
 */
export type UserMcpToolDescriptor = {
  /** `mcp_<serverId>_<tool>`, the name the model calls. */
  fullName: string;
  serverId: string;
  toolName: string;
  description: string;
  schema?: unknown;
};

/** The slice of {@link McpServerClient} this runtime drives. */
export type UserMcpClient = Pick<
  McpServerClient,
  "connect" | "callTool" | "getTools" | "isConnected" | "close" | "ping"
> & Partial<Pick<McpServerClient, "isConnecting" | "connectionGeneration">>;

export type UserMcpClientConfig = ConstructorParameters<typeof McpServerClient>[0];

export type UserMcpOAuthHandler = {
  getValidAccessToken: (serverId: string) => Promise<string | null>;
  hasOAuth: (serverId: string) => Promise<boolean>;
};

export type UserMcpRuntimeOptions = {
  /**
   * How a connection is made.
   *
   * Injected rather than imported because every value import would make this
   * module unloadable by the test runner, which reads it with Node's
   * type-stripping loader and cannot resolve extensionless specifiers. Keeping
   * the import type-only is what lets the runtime be tested against real
   * servers.
   */
  createClient: (config: UserMcpClientConfig) => UserMcpClient;
  oauth?: UserMcpOAuthHandler;
  audit?: (entry: Record<string, unknown>) => void;
  log?: (level: "info" | "warn" | "error", message: string, data?: unknown) => void;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  discoveryTimeoutMs?: number;
};

type Entry = {
  key: string;
  /** Workspace a stdio process runs in; `null` for a shared HTTP connection. */
  workspace: string | null;
  record: McpServerRecord;
  client: UserMcpClient;
  status: McpServerStatus;
  failedGeneration?: number;
  connecting?: Promise<McpTool[]>;
  lastDiscovery: McpTool[];
  oauthToken?: string | null;
  activeCalls: number;
  idle?: EventTarget;
  lastUsedAt: number;
};

/**
 * Servers whose processes may be alive at once.
 *
 * 16 is the width the app already uses for per-owner resource caps (watched
 * plugins, bus subscriptions, in-flight tools); a session that wants more than
 * sixteen MCP servers has a configuration problem, not a limit problem.
 */
const MAX_ACTIVE_SERVERS = 16;
const MAX_CACHED_CONNECTIONS = MAX_ACTIVE_SERVERS * 4;

export class UserMcpRuntime {
  private entries = new Map<string, Entry>();
  private statusRefreshes = new Map<string, Promise<void>>();
  private readonly calls = new McpCallRegistry();
  // Routing identity must survive a transport clearing its own tools on close.
  // These names are hints only: dispatch revalidates the fresh handshake list.
  // Keyed like `records`, so a project server never borrows the names of the
  // global server it overrides.
  private discoveredTools = new Map<string, { serverId: string; tools: Set<string> }>();
  // One copy of every saved server some workspace can use, keyed by
  // `recordKey`: a global server is shared by all workspaces, a project server
  // belongs to its project.
  private records = new Map<string, McpServerRecord>();
  // Which of those servers host-core reported active in each workspace. Every
  // workspace keeps its own answer, because a global server can be switched off
  // per project and a project server can override a global one.
  private workspaces = new Map<string, { projectPath: string | null; keys: string[] }>();
  private options: UserMcpRuntimeOptions;

  // Spelled out rather than a constructor parameter property, because the test
  // runner loads this file with Node's type-stripping loader, which rejects them.
  constructor(options: UserMcpRuntimeOptions) {
    this.options = options;
  }

  /**
   * Adopt host-core's active list for one workspace (`null` = no project).
   *
   * Other workspaces keep theirs: refreshing project B must not take project
   * A's servers away from a turn still running there. A workspace that was
   * never refreshed reads the projectless list. A connection is dropped when
   * its server's configuration changed, when its own workspace no longer lists
   * the server, or when no workspace lists it any more, so the next call
   * re-handshakes against what the user actually saved.
   */
  setRecords(records: McpServerRecord[], projectPath: string | null = null): void {
    const keys: string[] = [];
    for (const record of records) {
      const key = recordKey(record);
      this.records.set(key, { ...record });
      keys.push(key);
    }
    this.workspaces.set(workspaceIdentity(projectPath), { projectPath, keys });
    const listed = new Set([...this.workspaces.values()].flatMap((workspace) => workspace.keys));
    for (const key of [...this.records.keys()]) {
      if (!listed.has(key)) this.records.delete(key);
    }
    for (const key of [...this.discoveredTools.keys()]) {
      if (!listed.has(key)) this.discoveredTools.delete(key);
    }
    for (const [key, entry] of [...this.entries]) {
      const id = recordKey(entry.record);
      const next = this.records.get(id);
      // HTTP connections are shared by every workspace (`workspace === null`).
      const stillListed = entry.workspace === null || this.listedKeys(entry.workspace).includes(id);
      if (!next || !stillListed || configurationChanged(entry.record, next)) {
        entry.client.close();
        this.entries.delete(key);
        continue;
      }
      entry.record = next;
    }
  }

  /** The workspaces that hold their own list, for refreshing them all at once. */
  listedWorkspaces(): (string | null)[] {
    return [...this.workspaces.values()].map((workspace) => workspace.projectPath);
  }

  listRecords(projectPath: string | null = null): McpServerRecord[] {
    return this.listedRecords(projectPath).map((record) => ({ ...record }));
  }

  /** Per-server connection state for the Extensions page. */
  listStatuses(projectPath: string | null = null): McpServerStatus[] {
    const skipped = new Set(this.activeRecords(projectPath).slice(MAX_ACTIVE_SERVERS).map(recordKey));
    return this.listedRecords(projectPath).map((record) => {
      const entry = this.entries.get(connectionKey(record, projectPath));
      const status = entry ? { ...entry.status } : this.idleStatus(record.id);
      return skipped.has(recordKey(record)) ? { ...status, skippedOverCap: true } : status;
    });
  }

  private listedKeys(workspace: string): string[] {
    return (this.workspaces.get(workspace) ?? this.workspaces.get(workspaceIdentity(null)))?.keys ?? [];
  }

  /** The servers listed for a workspace, enabled or not. */
  private listedRecords(projectPath: string | null | undefined): McpServerRecord[] {
    return this.listedKeys(workspaceIdentity(projectPath))
      .map((key) => this.records.get(key))
      .filter((record): record is McpServerRecord => record !== undefined);
  }

  private activeRecords(projectPath: string | null | undefined): McpServerRecord[] {
    return this.listedRecords(projectPath).filter((record) => isActiveInProject(record, projectPath));
  }

  private admittedRecord(record: McpServerRecord, projectPath: string | null | undefined) {
    return this.activeRecords(projectPath).slice(0, MAX_ACTIVE_SERVERS)
      .find((candidate) => recordKey(candidate) === recordKey(record));
  }

  /** Confirm ready remote connections when the settings page refreshes. */
  async refreshStatuses(projectPath: string | null = null): Promise<McpServerStatus[]> {
    const visible = new Set(this.listedKeys(workspaceIdentity(projectPath)));
    await Promise.all([...this.entries].map(async ([key, entry]) => {
      if (entry.record.transport === "stdio" || !visible.has(recordKey(entry.record)) ||
        entry.status.state !== "ready" || entry.client.isConnecting?.()) return;
      let pending = this.statusRefreshes.get(key);
      if (!pending) {
        const generation = entry.client.connectionGeneration;
        pending = (async () => {
          try {
            await entry.client.ping();
          } catch (error) {
            if (this.entries.get(key) !== entry || generation !== entry.client.connectionGeneration) return;
            if (error instanceof McpHttpSessionExpiredError) {
              // Expiry permits discovery again; it is not a failed connection.
              // Preserve a replacement that another caller already opened.
              if (!entry.client.isConnected() && !entry.client.isConnecting?.()) {
                entry.status = {
                  ...entry.status,
                  state: "idle",
                  toolCount: 0,
                  toolNames: [],
                  updatedAt: Date.now(),
                };
              }
              return;
            }
            // A settings probe must not abort a tool call already in flight.
            // The next explicit retry can close the client once it is idle.
            const message = error instanceof Error ? error.message : "mcp server did not respond";
            entry.failedGeneration = generation;
            entry.status = {
              ...entry.status,
              state: "failed",
              toolCount: 0,
              message: message.slice(0, 500),
              updatedAt: Date.now(),
            };
          }
        })();
        this.statusRefreshes.set(key, pending);
      }
      try {
        await pending;
      } finally {
        if (this.statusRefreshes.get(key) === pending) this.statusRefreshes.delete(key);
      }
    }));
    return this.listStatuses(projectPath);
  }

  statusFor(serverId: string): McpServerStatus {
    const entry = [...this.entries.values()]
      .filter((candidate) => candidate.record.id === serverId)
      .sort((left, right) => right.status.updatedAt - left.status.updatedAt)[0];
    return entry ? { ...entry.status } : this.idleStatus(serverId);
  }

  private idleStatus(serverId: string): McpServerStatus {
    return {
      serverId,
      state: "idle",
      toolCount: 0,
      updatedAt: Date.now(),
    };
  }

  /**
   * Connect every server active in `projectPath` and return their tools.
   *
   * Called while assembling a session, so a slow or broken server must not block
   * the turn: each handshake has its own timeout and a failure is recorded as
   * status rather than thrown.
   */
  async toolsForProject(projectPath: string | null | undefined): Promise<UserMcpToolDescriptor[]> {
    const active = this.activeRecords(projectPath);
    const admitted = active.slice(0, MAX_ACTIVE_SERVERS);
    if (admitted.length < active.length) {
      this.options.log?.("warn", "user mcp servers skipped over the active cap", {
        limit: MAX_ACTIVE_SERVERS,
        skipped: active.length - admitted.length,
      });
    }
    const lists = await Promise.all(admitted.map((record) => this.connect(record, projectPath)));
    const out: UserMcpToolDescriptor[] = [];
    const listed = new Map(this.activeRecords(projectPath).slice(0, MAX_ACTIVE_SERVERS).map((current) => [recordKey(current), current]));
    admitted.forEach((record, index) => {
      const { entry, tools } = lists[index];
      const current = listed.get(recordKey(record));
      if (!entry || this.entries.get(entry.key) !== entry || !current || !isActiveInProject(current, projectPath)) return;
      // Offline declarations keep explicit retries reachable. Only the live
      // catalog authorizes dispatch, and each connection owns its own schema.
      for (const tool of entry.status.state === "failed" ? entry.lastDiscovery : tools) {
        out.push({
          fullName: userMcpToolName(record.id, tool.name),
          serverId: record.id,
          toolName: tool.name,
          description: tool.description ?? `${record.label} tool "${tool.name}" (MCP)`,
          schema: tool.inputSchema,
        });
      }
    });
    return out;
  }

  /** Whether a saved server advertised this name (not a readiness check). */
  hasTool(fullName: string): boolean {
    for (const { serverId, tools } of this.discoveredTools.values()) {
      for (const toolName of tools) {
        if (userMcpToolName(serverId, toolName) === fullName) return true;
      }
    }
    return false;
  }

  /**
   * Run a tool. The name carries the server id, but the lookup goes through the
   * cached tool list so a name the server never advertised is refused instead of
   * forwarded — and a server the user has since scoped away cannot be reached
   * from a session that still remembers the tool.
   */
  async callTool(
    fullName: string,
    args: unknown,
    projectPath: string | null | undefined,
    sessionId?: string,
  ): Promise<unknown> {
    return this.calls.run(sessionId, (signal) => this.callToolActive(fullName, args, projectPath, signal));
  }

  private async callToolActive(
    fullName: string,
    args: unknown,
    projectPath: string | null | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const found = this.findTool(fullName, projectPath);
    if (!found) {
      throw Object.assign(new Error(`unknown mcp tool: ${fullName}`), {
        errorCode: "TOOL_NOT_FOUND",
      });
    }
    const { record } = found;
    const assertAdmitted = () => {
      const current = this.admittedRecord(record, projectPath);
      if (!current) {
        throw Object.assign(
          new Error(`mcp server ${record.id} is not active for this session`),
          { errorCode: "TOOL_NOT_FOUND" },
        );
      }
      return current;
    };
    assertAdmitted();
    const { entry } = await this.connect(record, projectPath, true, signal);
    if (!entry) {
      throw Object.assign(new Error(`mcp server ${record.id} is unavailable`), {
        errorCode: "UNAVAILABLE",
      });
    }
    // Re-check this record immediately before every dispatch, including a
    // session-404 recovery, because configuration and scope can change at await.
    const assertActive = () => {
      const current = assertAdmitted();
      if (this.entries.get(entry.key) !== entry || configurationChanged(record, current)) {
        throw Object.assign(new Error(`mcp server ${record.id} is unavailable`), {
          errorCode: "UNAVAILABLE",
        });
      }
    };
    try {
      assertActive();
      if (entry.status.state !== "ready" || !entry.client.isConnected()) {
        throw Object.assign(new Error(`mcp server ${record.id} is unavailable`), {
          errorCode: "UNAVAILABLE",
        });
      }
      if (!entry.client.getTools().some((tool) => tool.name === found.toolName)) {
        throw Object.assign(new Error(`unknown mcp tool: ${fullName}`), {
          errorCode: "TOOL_NOT_FOUND",
        });
      }
      // The client repairs stateful HTTP sessions, but neither layer may replay
      // a failed tools/call whose execution outcome is unknown.
      let generation: number | undefined;
      try {
        const result = await entry.client.callTool(found.toolName, args, signal, () => {
          assertActive();
          // Keep the generation of the dispatch, not of the subsequent repair.
          generation ??= entry.client.connectionGeneration;
        });
        this.adoptConnectedTools(entry);
        return result;
      } catch (error) {
        const recoveryFailure = error instanceof McpHttpSessionExpiredError ? error.cause : undefined;
        const failure = recoveryFailure ?? error;
        const msg = failure instanceof Error ? failure.message : String(failure);
        const status = (failure as { status?: number }).status;
        const authRequired = status === 401;
        // A restarted HTTP server can reject the old session ID, or lose the
        // response after executing the call. Only a new call may reconnect.
        const disconnected = record.transport === "http" && !signal?.aborted &&
          (status === 404 || status === 502 || status === 503 || status === 504 ||
            (failure as { code?: string }).code === "TIMEOUT" ||
            failure instanceof TypeError || !entry.client.isConnected());
        const sameConnection = generation === entry.client.connectionGeneration;
        const failedRecovery = recoveryFailure !== undefined &&
          !entry.client.isConnected() && !entry.client.isConnecting?.();
        if (this.entries.get(entry.key) === entry && (failedRecovery || (sameConnection && (authRequired || disconnected)))) {
          entry.failedGeneration = entry.client.connectionGeneration;
          entry.status = {
            ...entry.status,
            state: "failed",
            toolCount: 0,
            toolNames: [],
            authRequired,
            message: msg.slice(0, 500),
            updatedAt: Date.now(),
          };
        } else {
          this.adoptConnectedTools(entry);
        }
        throw error;
      }
    } finally {
      releaseCall(entry);
    }
  }

  /**
   * Handshake once and report what happened, for the editor's "Test connection"
   * button. The connection is kept: a user who just tested a server is about to
   * use it.
   *
   * `saved` tests a record the workspace does not list — a disabled server, or
   * one in another project — without adopting it into any workspace.
   */
  async test(
    serverId: string,
    projectPath: string | null | undefined = null,
    saved?: McpServerRecord,
  ): Promise<McpServerStatus> {
    const record = saved ?? this.listedRecords(projectPath).find((entry) => entry.id === serverId);
    if (!record) {
      return {
        serverId,
        state: "failed",
        toolCount: 0,
        message: "server not found",
        updatedAt: Date.now(),
      };
    }
    // Retry the requested workspace and clear this server's other failed
    // workspace caches. A successful home test must not leave project sessions
    // stuck on an earlier failure. Never interrupt a handshake or tool call.
    const targetKey = connectionKey(record, projectPath);
    const savedKey = recordKey(record);
    for (const [key, entry] of [...this.entries]) {
      if (
        recordKey(entry.record) !== savedKey || entry.connecting || entry.activeCalls > 0 ||
        (key !== targetKey && entry.status.state !== "failed")
      ) continue;
      entry.client.close();
      this.entries.delete(key);
    }
    const { entry } = await this.connect(record, projectPath);
    return entry ? { ...entry.status } : {
      serverId,
      state: "failed",
      toolCount: 0,
      message: "connection cache is full; try again after active calls finish",
      updatedAt: Date.now(),
    };
  }

  /** Drop a cached connection and tools for a server. */
  invalidate(serverId: string): void {
    for (const [key, entry] of [...this.entries]) {
      if (entry.record.id === serverId) {
        entry.client.close();
        this.entries.delete(key);
      }
    }
    for (const [key, discovered] of [...this.discoveredTools]) {
      if (discovered.serverId === serverId) this.discoveredTools.delete(key);
    }
  }

  /** Drop every connection, e.g. on quit. */
  disposeAll(): void {
    this.calls.cancelAll();
    for (const entry of this.entries.values()) entry.client.close();
    this.entries.clear();
    this.statusRefreshes.clear();
    this.discoveredTools.clear();
  }

  cancelSessionCalls(sessionId: string): void {
    this.calls.cancelSession(sessionId);
  }

  /** Resolve a remembered tool name before checking the server's current admission. */
  private findTool(
    fullName: string,
    projectPath: string | null | undefined,
  ): { record: McpServerRecord; toolName: string } | undefined {
    for (const record of this.listedRecords(projectPath)) {
      for (const toolName of this.discoveredTools.get(recordKey(record))?.tools ?? []) {
        if (userMcpToolName(record.id, toolName) === fullName) {
          return { record, toolName };
        }
      }
    }
    return undefined;
  }

  private async connect(
    record: McpServerRecord,
    projectPath: string | null | undefined = null,
    pin = false,
    signal?: AbortSignal,
  ): Promise<{ tools: McpTool[]; entry?: Entry }> {
    let oauthToken: string | null = null;
    if (record.transport === "http" && this.options.oauth) {
      try {
        oauthToken = await waitForMcpConnection(this.options.oauth.getValidAccessToken(record.id), signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        oauthToken = null;
      }
    }

    const key = connectionKey(record, projectPath);
    let existing = this.entries.get(key);
    // Token refresh can run while Test connection or another session arrives.
    // Let existing calls/handshakes finish; rotate the transport when idle.
    if (
      existing && record.transport === "http" && existing.oauthToken !== oauthToken &&
      !existing.connecting && existing.activeCalls === 0
    ) {
      existing.client.close();
      this.entries.delete(key);
      existing = undefined;
    }

    if (!existing && !this.makeRoom()) {
      this.options.log?.("warn", "user mcp connection cache is full", {
        serverId: record.id,
        limit: MAX_CACHED_CONNECTIONS,
      });
      return { tools: [] };
    }

    if (existing?.connecting) {
      existing.lastUsedAt = Date.now();
      return this.awaitConnection(existing, existing.connecting, pin, signal);
    }
    // Session assembly must not repeatedly pay a broken server's connect
    // timeout. A later explicit tool call is a fresh request, however, and
    // gets a fresh handshake instead of staying unavailable forever.
    if (existing?.client.isConnected()) this.adoptConnectedTools(existing);
    if (existing?.status.state === "failed") {
      // A settings probe can mark a transport failed while an older call is
      // still in flight. Let that call finish rather than closing its client.
      if (!pin) {
        existing.lastUsedAt = Date.now();
        return { tools: [], entry: existing };
      }
      if (existing.activeCalls > 0) {
        existing.idle ??= new EventTarget();
        try {
          await once(existing.idle, "idle", { signal });
        } catch (error) {
          if (signal?.aborted) throw Object.assign(new Error("mcp tool call aborted"), { code: "TOOL_ABORTED" });
          throw error;
        }
        if (this.entries.get(key) !== existing) return { tools: [] };
        const current = this.listedRecords(projectPath).find((r) => recordKey(r) === recordKey(record));
        if (!current || !isActiveInProject(current, projectPath) || configurationChanged(record, current)) {
          return { tools: [] };
        }
        return this.connect(current, projectPath, pin, signal);
      }
      existing.client.close();
    }
    // Session assembly must not repeatedly pay a broken server's connect
    // timeout. A later explicit tool call is a fresh request, however, and
    // gets a fresh handshake instead of staying unavailable forever.
    if (existing?.client.isConnected()) this.adoptConnectedTools(existing);
    if (existing?.status.state === "failed") {
      // A settings probe can mark a transport failed while an older call is
      // still in flight. Let that call finish rather than closing its client.
      if (!pin || existing.activeCalls > 0) {
        if (pin) existing.activeCalls += 1;
        existing.lastUsedAt = Date.now();
        return { tools: [], entry: existing };
      }
      existing.client.close();
    }
    if (existing?.client.isConnected()) {
      if (pin) existing.activeCalls += 1;
      existing.lastUsedAt = Date.now();
      return { tools: existing.client.getTools(), entry: existing };
    }

    const entry = existing ?? this.createEntry(record, oauthToken, key, projectPath);
    entry.lastUsedAt = Date.now();
    entry.connecting = this.handshake(record, entry).finally(() => {
      entry.connecting = undefined;
    });
    return this.awaitConnection(entry, entry.connecting, pin, signal);
  }

  private async awaitConnection(entry: Entry, pending: Promise<McpTool[]>, pin: boolean, signal?: AbortSignal) {
    if (pin) entry.activeCalls += 1;
    try {
      return { tools: await waitForMcpConnection(pending, signal), entry };
    } catch (error) {
      if (pin) releaseCall(entry);
      throw error;
    }
  }

  private async handshake(record: McpServerRecord, entry: Entry): Promise<McpTool[]> {
    entry.status = {
      ...entry.status,
      state: "connecting",
      updatedAt: Date.now(),
    };
    try {
      const tools = await entry.client.connect();
      // An edited/deleted record must not resurrect a discarded connection.
      if (this.entries.get(entry.key) !== entry) {
        entry.client.close();
        return [];
      }
      this.adoptTools(entry, tools);
      return tools;
    } catch (error) {
      const msg = (error as Error).message || "";
      const is401 = msg.includes("401");
      entry.failedGeneration = entry.client.connectionGeneration;
      entry.status = {
        serverId: record.id,
        state: "failed",
        toolCount: 0,
        message: msg.slice(0, 500),
        updatedAt: Date.now(),
        authRequired: is401,
      };
      this.options.log?.("warn", "user mcp server failed to connect", {
        serverId: record.id,
        message: entry.status.message,
      });
      return [];
    }
  }

  private adoptConnectedTools(entry: Entry): void {
    // A failed probe remains authoritative for its own connection only.
    const canAdopt = entry.status.state === "ready" || entry.status.state === "idle" ||
      (entry.status.state === "failed" && entry.failedGeneration !== entry.client.connectionGeneration);
    if (this.entries.get(entry.key) === entry && canAdopt && entry.client.isConnected()) {
      this.adoptTools(entry, entry.client.getTools());
    }
  }

  /** Refresh readiness from the current handshake, retaining names only as routing hints. */
  private adoptTools(entry: Entry, tools: McpTool[]): void {
    entry.lastDiscovery = tools;
    const key = recordKey(entry.record);
    const catalog = this.discoveredTools.get(key) ?? {
      serverId: entry.record.id,
      tools: new Set<string>(),
    };
    for (const tool of tools) catalog.tools.add(tool.name);
    this.discoveredTools.set(key, catalog);
    entry.status = {
      serverId: entry.record.id,
      state: "ready",
      toolCount: tools.length,
      toolNames: tools.map((tool) => tool.name),
      updatedAt: Date.now(),
      authRequired: false,
    };
  }

  private createEntry(
    record: McpServerRecord,
    oauthToken: string | null | undefined,
    key: string,
    projectPath: string | null | undefined,
  ): Entry {
    const headers = {
      ...(record.headers ?? {}),
      ...(oauthToken ? { Authorization: `Bearer ${oauthToken}` } : {}),
    };
    const customTimeoutMs =
      typeof record.timeoutSeconds === "number" && record.timeoutSeconds > 0
        ? record.timeoutSeconds * 1000
        : undefined;
    const client = this.options.createClient({
      // Stdio servers inherit the session workspace as their cwd. HTTP
      // transports do not spawn a child and keep the existing home default.
      rootPath: record.transport === "stdio" ? workspacePath(projectPath) : homedir(),
      commandPolicy: "trusted",
      server: {
        id: record.id,
        label: record.label,
        transport: record.transport,
        command: record.command,
        args: record.args ?? [],
        env: record.env ?? {},
        url: record.url,
        headers,
      },
      values: record.transport === "stdio" ? (record.env ?? {}) : headers,
      audit: this.options.audit,
      auditScope: "mcp",
      connectTimeoutMs: customTimeoutMs ?? this.options.connectTimeoutMs,
      callTimeoutMs: customTimeoutMs ? Math.max(customTimeoutMs, this.options.callTimeoutMs ?? 0) : this.options.callTimeoutMs,
      discoveryTimeoutMs: customTimeoutMs ? Math.max(customTimeoutMs, this.options.discoveryTimeoutMs ?? 0) : this.options.discoveryTimeoutMs,
    });
    const entry: Entry = {
      key,
      workspace: record.transport === "stdio" ? workspaceIdentity(projectPath) : null,
      record,
      client,
      oauthToken,
      activeCalls: 0,
      lastDiscovery: [],
      lastUsedAt: Date.now(),
      status: {
        serverId: record.id,
        state: "idle",
        toolCount: 0,
        updatedAt: Date.now(),
      },
    };
    this.entries.set(key, entry);
    return entry;
  }

  private makeRoom(): boolean {
    if (this.entries.size < MAX_CACHED_CONNECTIONS) return true;
    const candidate = [...this.entries.values()]
      .filter((entry) =>
        !entry.connecting &&
        entry.activeCalls === 0 &&
        !this.statusRefreshes.has(entry.key)
      )
      .sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
    if (!candidate) return false;
    candidate.client.close();
    this.entries.delete(candidate.key);
    return true;
  }
}

function releaseCall(entry: Entry): void {
  entry.activeCalls -= 1;
  if (entry.activeCalls === 0) entry.idle?.dispatchEvent(new Event("idle"));
}

function workspacePath(projectPath: string | null | undefined): string {
  return projectPath ? resolve(projectPath) : homedir();
}

function workspaceIdentity(projectPath: string | null | undefined): string {
  const rootPath = workspacePath(projectPath);
  return process.platform === "win32" ? rootPath.toLowerCase() : rootPath;
}

/**
 * Which saved server a record is: a global server is one server everywhere,
 * while a project server is its own server even when it reuses a global id.
 */
function recordKey(record: McpServerRecord): string {
  return record.level === "project" && record.projectPath
    ? JSON.stringify([record.id, workspaceIdentity(record.projectPath)])
    : JSON.stringify([record.id]);
}

function connectionKey(record: McpServerRecord, projectPath: string | null | undefined): string {
  if (record.transport !== "stdio") return JSON.stringify([recordKey(record), "http"]);
  return JSON.stringify([recordKey(record), workspaceIdentity(projectPath)]);
}

/**
 * Whether a saved edit invalidates a live connection. Scope, label and
 * description do not: they change who may call the server, not what it is.
 */
export function configurationChanged(before: McpServerRecord, after: McpServerRecord): boolean {
  if (before.enabled !== after.enabled && !after.enabled) return true;
  return (
    before.transport !== after.transport ||
    before.command !== after.command ||
    JSON.stringify(before.args ?? []) !== JSON.stringify(after.args ?? []) ||
    JSON.stringify(before.env ?? {}) !== JSON.stringify(after.env ?? {}) ||
    before.url !== after.url ||
    JSON.stringify(before.headers ?? {}) !== JSON.stringify(after.headers ?? {}) ||
    before.timeoutSeconds !== after.timeoutSeconds
  );
}
