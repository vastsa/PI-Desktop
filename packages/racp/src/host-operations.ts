import type { Principal, SessionSummary } from "@pi-desktop/agent-host";
import type { adminOperations, catalogOperations } from "@pi-desktop/shared";
import type {
  AgentPromptAttachment,
  BuiltinMode,
  RacpAttachment,
  RacpDevice,
  RacpRole,
  RacpParams,
  RacpResult,
  FsEntry,
  FsReadResult,
  RacpProjectSummary,
  WorkspaceDiff,
  WorkspaceToolExecute, WorkspaceToolAbort, WorkspaceToolResult, CommandShellOption, WorkspaceFilesRequest,
  WorkspacePluginFilesRequest, WorkspacePluginFilesResult,
} from "@pi-desktop/shared";

/**
 * Everything the RACP server delegates to the Host besides the Agent Host
 * module: session catalog mutations, projects, workspace reads, terminals.
 * `aiuo-host` implements these on host-core and its filesystem; a test hands
 * the server fakes. The server itself never touches host-core RPC, a
 * filesystem, or a pty, so the boundary of security §7 holds by construction.
 */
export type SessionCreateInput = {
  title?: string;
  projectId?: string;
  mode?: BuiltinMode;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  permissionMode?: "ask" | "accept-edits" | "auto";
};

export type SessionConfigureInput = {
  mode?: BuiltinMode;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  permissionMode?: "ask" | "accept-edits" | "auto";
};

export interface RacpSessionCatalog {
  list(): Promise<SessionSummary[]>;
  create(input: SessionCreateInput, principal: Principal): Promise<SessionSummary>;
  configure(sessionId: string, input: SessionConfigureInput): Promise<SessionSummary>;
  fork(sessionId: string, input: { title?: string; throughMessageId?: string }): Promise<SessionSummary>;
  rename(sessionId: string, title: string): Promise<void>;
  /** Apply the Host's first-prompt fallback title; false when it was refused. */
  deriveTitle(sessionId: string, title: string): Promise<boolean>;
  delete(sessionId: string): Promise<void>;
  compact(sessionId: string): Promise<{ accepted: boolean }>;
}

export type ProjectBrowseEntry = { name: string; path: string };

export interface RacpProjectCatalog {
  list(): Promise<RacpProjectSummary[]>;
  /** Canonicalize and validate a Host directory, register it, return its id. */
  register(path: string): Promise<RacpProjectSummary & { path: string }>;
  /** Directories under `path` (or the user's home when omitted), bounded. */
  browse(path?: string): Promise<{ path: string; parent?: string; entries: ProjectBrowseEntry[] }>;
}

export interface RacpWorkspaceAccess {
  list(sessionId: string, path: string): Promise<{ entries: FsEntry[] }>;
  read(sessionId: string, path: string): Promise<FsReadResult>;
  diff(sessionId: string): Promise<WorkspaceDiff>;
}

export type TerminalOpenResult = {
  terminalId: string;
  /** Bounded replay ring, base64 (spec §6.2). */
  replay: string;
  cols: number;
  rows: number;
};

export interface RacpTerminalAccess {
  open(
    sessionId: string,
    options: { cols: number; rows: number },
    sink: { output: (data: string) => void; exit: (code: number | null) => void },
  ): Promise<TerminalOpenResult>;
  input(terminalId: string, data: string): Promise<void>;
  resize(terminalId: string, cols: number, rows: number): Promise<void>;
  close(terminalId: string): Promise<void>;
  /** Re-attach a subscriber after a reconnect; returns the replay ring. */
  attach(terminalId: string, sink: { output: (data: string) => void; exit: (code: number | null) => void }): Promise<TerminalOpenResult | null>;
  detach(terminalId: string): void;
}

/** The Host's device table, for owners. Ids are principal subjects. */
export interface RacpDeviceAccess {
  list(): Promise<Array<Omit<RacpDevice, "current">>>;
  setRoles(deviceId: string, roles: RacpRole[]): Promise<void>;
}

/** Uploads for remote turns; `owner` is the device that created them (spec §10). */
export interface RacpAttachmentAccess {
  create(input: RacpParams<"attachment/create">, owner: string): Promise<RacpAttachment>;
  append(id: string, offset: number, bytes: Uint8Array, owner: string): Promise<{ receivedBytes: number }>;
  complete(id: string, owner: string): Promise<RacpAttachment>;
  resolve(ids: readonly string[], sessionId: string, owner: string): AgentPromptAttachment[];
  retain(ids: readonly string[]): void;
  readBlob(ref: string, offset: number, length: number): Promise<RacpResult<"blob/read">>;
}

type CatalogOperation = keyof typeof catalogOperations;
/** Ready-to-render reads and organization; `principal` is the device asking. */
export type RacpCatalogAccess = {
  [K in CatalogOperation]: (input: RacpParams<K>, principal: Principal) => Promise<RacpResult<K>>;
};

/** Settings of the installation. A Host binds what it has; the rest is not advertised. */
export type RacpAdminAccess = {
  [K in keyof typeof adminOperations]?: (input: RacpParams<K>, principal: Principal) => Promise<RacpResult<K>>;
};

export type RacpHostOperations = {
  admin?: RacpAdminAccess;
  catalog?: RacpCatalogAccess;
  /** Refuses a turn the Host's own rules forbid, and holds the session until `release`. */
  admitTurn?: (sessionId: string) => Promise<() => void>;
  devices?: RacpDeviceAccess;
  attachments?: RacpAttachmentAccess;
  sessions: RacpSessionCatalog;
  projects: RacpProjectCatalog;
  workspace: RacpWorkspaceAccess;
  terminal?: RacpTerminalAccess;
  workspaceFiles?: { read(input: WorkspaceFilesRequest): Promise<unknown> };
  workspacePluginFiles?: { read(input: WorkspacePluginFilesRequest): Promise<WorkspacePluginFilesResult> };
  workspaceTools?: {
    execute(input: WorkspaceToolExecute, owner: { deviceId: string; connectionId: string }): Promise<WorkspaceToolResult>;
    abort(input: WorkspaceToolAbort, owner: { deviceId: string; connectionId: string }): Promise<void>;
    shell(): Promise<CommandShellOption>;
    disconnect(connectionId: string): Promise<void>;
  };
  /** Owner-only: revoke a paired device (spec `session/revoke`). */
  revokeDevice?: (deviceId: string) => Promise<boolean>;
};
