import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { toolBinding } from "./runtime/tool-binding.ts";
import { resolve } from "node:path";
import {
  isActiveInProject,
  type McpServerRecord,
  type McpServerStatus,
} from "@pi-desktop/shared";
import { userMcpToolName } from "@pi-desktop/plugin-sdk";
import type { McpServerClient, McpTool } from "./plugin-mcp";
import { McpCallRegistry } from "./mcp-call-registry.ts";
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
  binding: string;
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
> & Partial<Pick<McpServerClient, "isConnecting">>;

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
  connecting?: Promise<McpTool[]>;
  oauthToken?: string | null;
  activeCalls: number;
  lastUsedAt: number;
};

type Workspace = {
  projectPath: string | null;
  keys: string[];
  /** Local directory a stdio server runs in for this workspace. */
  spawnRoot: string;
  /** The identity belongs to a remote session, never a local folder. */
  remote: boolean;
};

/**
 * How a workspace registers its user MCP servers.
 *
 * `remote` marks an identity that belongs to a remote session: an opaque
 * `remote-project:<id>` or the remote directory of a legacy session. Its
 * stdio servers run on this machine from home, never from the identity path.
 */
export type UserMcpWorkspaceOptions = {
  remote?: boolean;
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
  private workspaces = new Map<string, Workspace>();
  // Servers left above the active cap at the last session assembly, keyed like
  // `workspaces`. They were excluded from that workspace's session (a shared
  // HTTP connection may still serve another workspace), and the flag must be
  // visible in their status instead of only in a log line (#2734).
  private skippedOverCap = new Map<string, Set<string>>();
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
  setRecords(
    records: McpServerRecord[],
    projectPath: string | null = null,
    options: UserMcpWorkspaceOptions = {},
  ): void {
    const keys: string[] = [];
    for (const record of records) {
      const key = recordKey(record);
      if (!isDeepStrictEqual(this.records.get(key), record)) this.records.set(key, { ...record });
      keys.push(key);
    }
    const identity = workspaceIdentity(projectPath);
    const remote = options.remote ?? this.workspaces.get(identity)?.remote ?? Boolean(projectPath?.startsWith("remote-project:"));
    // #3351: a remote project is an opaque identity, not a local directory to
    // spawn in; its user-level stdio servers run on this machine from home.
    const spawnRoot = remote || !projectPath ? homedir() : resolve(projectPath);
    this.workspaces.set(identity, { projectPath, keys, spawnRoot, remote });
    const skipped = this.skippedOverCap.get(identity);
    if (skipped) {
      for (const key of skipped) {
        if (!keys.includes(key)) skipped.delete(key);
      }
    }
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

  /** Whether a workspace identity belongs to a remote session, never a local folder. */
  isRemoteWorkspace(projectPath: string | null | undefined): boolean {
    if (!projectPath) return false;
    if (projectPath.startsWith("remote-project:")) return true;
    return this.workspaces.get(workspaceIdentity(projectPath))?.remote === true;
  }

  listRecords(projectPath: string | null = null): McpServerRecord[] {
    return this.listedRecords(projectPath).map((record) => ({ ...record }));
  }

  /** Per-server connection state for the Extensions page. */
  listStatuses(projectPath: string | null = null): McpServerStatus[] {
    const skipped = this.skippedOverCap.get(workspaceIdentity(projectPath));
    return this.listedRecords(projectPath).map((record) => {
      const status = this.statusForRecord(record);
      return skipped?.has(recordKey(record)) ? { ...status, skippedOverCap: true } : status;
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

  /** Confirm ready remote connections when the settings page refreshes. */
  async refreshStatuses(projectPath: string | null = null): Promise<McpServerStatus[]> {
    await Promise.all([...this.entries].map(async ([key, entry]) => {
      if (entry.record.transport === "stdio" || entry.status.state !== "ready" || entry.client.isConnecting?.()) return;
      let pending = this.statusRefreshes.get(key);
      if (!pending) {
        pending = (async () => {
          try {
            await entry.client.ping();
          } catch (error) {
            if (this.entries.get(key) !== entry) return;
            if (error instanceof McpHttpSessionExpiredError) {
              // Expiry permits discovery again; it is not a failed connection.
              // Preserve a replacement that another caller already opened.
              if (!entry.client.isConnected() && !entry.client.isConnecting?.()) {
                entry.status = { ...entry.status, state: "idle", toolCount: 0, toolNames: [], updatedAt: Date.now() };
              }
              return;
            }
            // A settings probe must not abort a tool call already in flight.
            // Test connection will close this client before retrying.
            const message = error instanceof Error ? error.message : "mcp server did not respond";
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
    return this.latestStatus(serverId, (record) => record.id === serverId);
  }

  /** Status of one saved server, never of a same-id server in another project. */
  private statusForRecord(record: McpServerRecord): McpServerStatus {
    const key = recordKey(record);
    return this.latestStatus(record.id, (candidate) => recordKey(candidate) === key);
  }

  private latestStatus(
    serverId: string,
    matches: (record: McpServerRecord) => boolean,
  ): McpServerStatus {
    const entry = [...this.entries.values()]
      .filter((candidate) => matches(candidate.record))
      .sort((left, right) => right.status.updatedAt - left.status.updatedAt)[0];
    if (entry) return { ...entry.status };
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
    const active = this.listedRecords(projectPath).filter((record) => isActiveInProject(record, projectPath));
    const admitted = active.slice(0, MAX_ACTIVE_SERVERS);
    this.skippedOverCap.set(
      workspaceIdentity(projectPath),
      new Set(active.slice(MAX_ACTIVE_SERVERS).map((record) => recordKey(record))),
    );
    if (admitted.length < active.length) {
      this.options.log?.("warn", "user mcp servers skipped over the active cap", {
        limit: MAX_ACTIVE_SERVERS,
        skipped: active.length - admitted.length,
      });
    }
    const lists = await Promise.all(admitted.map(async (record) => {
      const result = await this.connect(record, projectPath);
      return result.tools;
    }));
    const out: UserMcpToolDescriptor[] = [];
    admitted.forEach((record, index) => {
      for (const tool of lists[index]) {
        out.push({
          // #3351: bindings follow the canonical workspace identity, so catalog
          // assembly and dispatch in the same remote session agree on the tool.
          binding: toolBinding(record, workspaceIdentity(projectPath), tool.name),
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
    binding?: string,
    beforeDispatch?: () => void,
  ): Promise<unknown> {
    return this.calls.run(sessionId, (signal) => this.callToolActive(fullName, args, projectPath, signal, binding, beforeDispatch));
  }

  private async callToolActive(
    fullName: string,
    args: unknown,
    projectPath: string | null | undefined,
    signal?: AbortSignal,
    binding?: string,
    beforeDispatch?: () => void,
  ): Promise<unknown> {
    const found = this.findTool(fullName, projectPath);
    if (!found || (binding !== undefined && binding !== toolBinding(found.record, workspaceIdentity(projectPath), found.toolName))) {
      throw Object.assign(new Error(`unknown mcp tool: ${fullName}`), {
        errorCode: "TOOL_NOT_FOUND",
      });
    }
    const { record } = found;
    if (!isActiveInProject(record, projectPath)) {
      throw Object.assign(
        new Error(`mcp server ${record.id} is not active for this session`),
        { errorCode: "TOOL_NOT_FOUND" },
      );
    }
    const { entry } = await this.connect(record, projectPath, true);
    if (!entry) {
      throw Object.assign(new Error(`mcp server ${record.id} is unavailable`), {
        errorCode: "UNAVAILABLE",
      });
    }
    // Re-check this record immediately before every dispatch, including a
    // session-404 recovery, because configuration and scope can change at await.
    const assertActive = () => {
      beforeDispatch?.();
      const key = recordKey(record);
      const current = this.listedRecords(projectPath).find((candidate) => recordKey(candidate) === key);
      if (!current || !isActiveInProject(current, projectPath) || (binding !== undefined && current !== record)) {
        throw Object.assign(
          new Error(`mcp server ${record.id} is not active for this session`),
          { errorCode: "TOOL_NOT_FOUND" },
        );
      }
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
      try {
        const result = await entry.client.callTool(found.toolName, args, signal, assertActive);
        this.adoptConnectedTools(entry);
        return result;
      } catch (error) {
        const msg = (error as Error).message || "";
        const authRequired = msg.includes("401") || (error as { status?: number }).status === 401;
        if (this.entries.get(entry.key) === entry && (
          authRequired || (!entry.client.isConnected() && !entry.client.isConnecting?.())
        )) {
          entry.status = {
            ...entry.status,
            state: "failed",
            toolCount: 0,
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
      entry.activeCalls -= 1;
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

  /** Resolve a tool name against the servers this workspace lists. */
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
  ): Promise<{ tools: McpTool[]; entry?: Entry }> {
    let oauthToken: string | null = null;
    if (record.transport === "http" && this.options.oauth) {
      try {
        oauthToken = await this.options.oauth.getValidAccessToken(record.id);
      } catch {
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
      if (pin) existing.activeCalls += 1;
      existing.lastUsedAt = Date.now();
      return { tools: await existing.connecting, entry: existing };
    }
    // Session assembly must not repeatedly pay a broken server's connect
    // timeout. A later explicit tool call is a fresh request, however, and
    // gets a fresh handshake instead of staying unavailable forever.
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
      // A cancelled recovery waiter may leave a completed background handshake.
      this.adoptConnectedTools(existing);
      if (pin) existing.activeCalls += 1;
      existing.lastUsedAt = Date.now();
      return { tools: existing.client.getTools(), entry: existing };
    }

    const entry = existing ?? this.createEntry(record, oauthToken, key, projectPath);
    if (pin) entry.activeCalls += 1;
    entry.lastUsedAt = Date.now();
    entry.connecting = this.handshake(record, entry).finally(() => {
      entry.connecting = undefined;
    });
    return { tools: await entry.connecting, entry };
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
    // A failed status probe must outlive a successful call on the older session.
    const canAdopt = entry.status.state === "ready" || entry.status.state === "idle";
    if (this.entries.get(entry.key) === entry && canAdopt && entry.client.isConnected()) {
      this.adoptTools(entry, entry.client.getTools());
    }
  }

  /** Refresh readiness from the current handshake, retaining names only as routing hints. */
  private adoptTools(entry: Entry, tools: McpTool[]): void {
    const key = recordKey(entry.record);
    const catalog = this.discoveredTools.get(key) ?? { serverId: entry.record.id, tools: new Set<string>() };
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
      // Stdio servers inherit the session workspace's local directory as their
      // cwd; a remote workspace's identity is not a local path, so its servers
      // run from home. HTTP transports do not spawn a child and keep home.
      rootPath: record.transport === "stdio" ? this.spawnRoot(projectPath) : homedir(),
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

  private spawnRoot(projectPath: string | null | undefined): string {
    const workspace = this.workspaces.get(workspaceIdentity(projectPath));
    if (workspace) return workspace.spawnRoot;
    if (!projectPath || projectPath.startsWith("remote-project:")) return homedir();
    return resolve(projectPath);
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

/**
 * Canonical workspace identity for activation keys, connection caches and tool
 * bindings. A `remote-project:` id is opaque: resolving or case-folding it would
 * manufacture a local path or merge distinct remote hosts, so it is kept
 * verbatim as host-core does. The process cwd is resolved separately when a
 * stdio client is created.
 */
function workspaceIdentity(projectPath: string | null | undefined): string {
  if (projectPath?.startsWith("remote-project:")) return projectPath;
  const identity = !projectPath ? homedir() : resolve(projectPath);
  return process.platform === "win32" ? identity.toLowerCase() : identity;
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
