/**
 * Desktop's side of the RACP catalog. Reads go to host-core; every mutation
 * runs the same handler the Desktop UI calls, so locks, mode snapshots and
 * runtime cleanup stay in one place. Each operation names its handler: there is
 * no way to select a channel from the wire (security §7).
 */
import { RacpError, type SessionSummary } from "@pi-desktop/agent-host";
import {
  AttachmentUploads,
  browseDirectories,
  canonicalDirectory,
  readAttachmentBlob,
  sessionWorkspaceAccess,
  withSessionProjectIds,
  type HostSessionRecord,
} from "@pi-desktop/host-runtime";
import { LanError } from "../lan-webui/ports";
import { createAdminOperations } from "./admin";
import type { RacpCatalogAccess, RacpDeviceAccess, RacpHostOperations } from "@pi-desktop/racp";
import { IPC, RACP_DEFAULT_LIMITS, type RacpProjectSummary } from "@pi-desktop/shared";

export type RacpHostLink = { call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> };

export type DesktopOperationsDeps = {
  dataDir: string;
  getHost(): RacpHostLink | null;
  /** In-process IPC dispatch; callers here pass fixed channels only. */
  invoke(channel: string, args: readonly unknown[]): Promise<unknown>;
  devices: RacpDeviceAccess;
  revokeDevice(deviceId: string): Promise<boolean>;
  catalog?: RacpCatalogAccess;
  admitTurn?: RacpHostOperations["admitTurn"];
  /** Resolves an id from `project/catalog`. */
  projectPath?(projectId: string): Promise<string>;
  browseRoot?: string;
  /** A device changed app settings: Desktop must re-read them before its next save. */
  settingsChanged(): void;
};

type ProjectRow = { id: number | string; path: string; name?: string };

/** Desktop handlers throw `errorCode`; the wire needs a RACP code. */
function wireError(error: unknown): never {
  if (error instanceof RacpError) throw error;
  if (error instanceof LanError) throw new RacpError(error.code, error.code);
  const source = error as { errorCode?: string; data?: { errorCode?: string } } | null;
  const code = source?.data?.errorCode ?? source?.errorCode;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "INVALID_PARAMS") throw new RacpError("INVALID_ARGUMENT", message);
  if (code?.startsWith("PLAN_")) throw new RacpError("CONFLICT", message, { details: { code } });
  if (code === "HOST_UNAVAILABLE") throw new RacpError("AGENT_UNAVAILABLE", message, { retriable: true });
  throw new RacpError(code ?? "INTERNAL", message);
}

/** Views refuse with their own codes; every caller sees them as RACP errors. */
function wireCatalog(catalog: RacpCatalogAccess): RacpCatalogAccess {
  return Object.fromEntries(Object.entries(catalog).map(([name, run]) => [
    name, (...args: Parameters<typeof run>) => (run as (...input: typeof args) => Promise<unknown>)(...args).catch(wireError),
  ])) as RacpCatalogAccess;
}

export function createDesktopOperations(deps: DesktopOperationsDeps): RacpHostOperations {
  const host = (): RacpHostLink => {
    const link = deps.getHost();
    if (!link) throw new RacpError("AGENT_UNAVAILABLE", "host-core is not running", { retriable: true });
    return link;
  };
  const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> => (deps.invoke(channel, args) as Promise<T>).catch(wireError);
  const projectRows = async () => (await host().call<{ projects?: ProjectRow[] }>("projects.list")).projects ?? [];
  const list = async (): Promise<SessionSummary[]> => {
    const { sessions } = await host().call<{ sessions?: HostSessionRecord[] }>("session.list");
    return withSessionProjectIds(host(), sessions ?? []);
  };
  const record = async (sessionId: string): Promise<HostSessionRecord> => {
    const { session } = await host().call<{ session?: HostSessionRecord | null }>("session.get", { id: sessionId, messageLimit: 1, contentLimit: 1 });
    if (!session) throw new RacpError("NOT_FOUND", `session ${sessionId} is unknown`);
    return session;
  };
  const summary = async (sessionId: string) => (await withSessionProjectIds(host(), [await record(sessionId)]))[0]!;
  const created = async (result: { session?: { id?: string } | null }) => {
    if (!result?.session?.id) throw new RacpError("INTERNAL", "the session was not created");
    return result.session.id;
  };
  const uploads = new AttachmentUploads({ dataDir: deps.dataDir, limits: { maxBytes: RACP_DEFAULT_LIMITS.maxAttachmentBytes } });

  const configure: RacpHostOperations["sessions"]["configure"] = async (sessionId, input) => {
    // host-core requires a mode; the stored one is written back unchanged.
    const mode = input.mode ?? (await record(sessionId)).mode ?? "agent";
    await invoke(IPC.invoke.sessionConfigure, sessionId, { ...input, mode });
    return summary(sessionId);
  };

  return {
    sessions: {
      list,
      async create({ projectId, permissionMode, ...input }) {
        const known = projectId ? (await projectRows()).find((row) => String(row.id) === projectId)?.path : null;
        const projectPath = known === undefined && deps.projectPath ? await deps.projectPath(projectId!).catch(wireError) : known;
        if (projectPath === undefined) throw new RacpError("NOT_FOUND", `project ${projectId} is unknown`);
        const id = await created(await invoke(IPC.invoke.sessionCreate, { ...input, projectPath }));
        return permissionMode ? configure(id, { permissionMode }) : summary(id);
      },
      configure,
      async fork(sessionId, input) {
        return summary(await created(await invoke(IPC.invoke.sessionFork, { sessionId, title: input.title, throughMessageId: input.throughMessageId })));
      },
      async rename(sessionId, title) { await invoke(IPC.invoke.sessionRename, sessionId, title); },
      async deriveTitle(sessionId, title) {
        return (await invoke<{ updated?: boolean }>(IPC.invoke.sessionDeriveTitle, sessionId, title)).updated === true;
      },
      async delete(sessionId) { await invoke(IPC.invoke.sessionDelete, sessionId); },
      compact: (sessionId) => invoke<{ accepted: boolean }>(IPC.invoke.agentCompact, { sessionId }),
    },
    projects: {
      async list(): Promise<RacpProjectSummary[]> {
        return (await projectRows()).map((row) => ({ id: String(row.id), label: row.name || row.path.split(/[\\/]/).at(-1) || row.path, archived: false }));
      },
      async register(path) {
        const directory = await canonicalDirectory(path);
        const known = async () => (await projectRows()).find((row) => row.path === directory);
        if (!(await known())) {
          await invoke(IPC.invoke.projectGroupCreate, { name: directory.split(/[\\/]/).filter(Boolean).at(-1) ?? directory, folders: [directory] });
        }
        const row = await known();
        if (!row) throw new RacpError("INTERNAL", "the project was not registered");
        return { id: String(row.id), label: row.name || directory, archived: false, path: row.path };
      },
      browse: (path) => browseDirectories(path, deps.browseRoot),
    },
    workspace: sessionWorkspaceAccess(record),
    attachments: {
      create: (input, owner) => uploads.create(input, owner),
      append: (id, offset, bytes, owner) => uploads.append(id, offset, bytes, owner),
      complete: (id, owner) => uploads.complete(id, owner),
      resolve: (ids, sessionId, owner) => uploads.resolve(ids, sessionId, owner),
      retain: (ids) => uploads.retain(ids),
      readBlob: (ref, offset, length) => readAttachmentBlob(deps.dataDir, ref, offset, length),
    },
    ...(deps.catalog ? { catalog: wireCatalog(deps.catalog) } : {}),
    ...(deps.admitTurn ? { admitTurn: (sessionId: string) => deps.admitTurn!(sessionId).catch(wireError) } : {}),
    admin: createAdminOperations({ invoke, changed: deps.settingsChanged }),
    devices: deps.devices,
    revokeDevice: deps.revokeDevice,
  };
}
