import {
  IPC, RACP_PERMISSION_MODES, RACP_SESSION_MODES,
  type RemoteHostCreateSessionRequest,
} from "@pi-desktop/shared";
import type { RemoteHostsBoot } from "../bootstrap/remote-hosts.js";
import type { IpcRegistrar } from "./types.js";

/** POSIX, or a Windows drive or UNC path: a paired Host may run on macOS, Linux, or Windows. */
const isAbsoluteHostPath = (path: string) => /^(\/|\\\\|[a-z]:[\\/])/i.test(path);

function invalid(field: string): never {
  throw Object.assign(new Error(`invalid ${field}`), { errorCode: "INVALID_ARGUMENT", field });
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("request");
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) invalid(field);
  return value.trim();
}
function hostKey(input: Record<string, unknown>): string {
  const key = text(input.hostKey, "hostKey", 200);
  if (key.includes(":")) invalid("hostKey");
  return key;
}

/** The remote-only entry points never dispatch arbitrary RACP method names. */
export function registerRemoteSessionIpc(registrar: IpcRegistrar, getBoot: () => RemoteHostsBoot): void {
  registrar.handle(IPC.invoke.remoteHostReconnect, async (request: unknown) => {
    const key = hostKey(object(request));
    return { host: await getBoot().reconnectHost(key) };
  });
  registrar.handle(IPC.invoke.remoteHostProjects, async (request: unknown) => {
    return { projects: await getBoot().projects(hostKey(object(request))) };
  });
  registrar.handle(IPC.invoke.remoteHostBrowseProjects, async (request: unknown) => {
    const input = object(request);
    const key = hostKey(input);
    const path = input.path === undefined ? undefined : text(input.path, "path", 4096);
    if (path !== undefined && !isAbsoluteHostPath(path)) invalid("path");
    return getBoot().browseProjects(key, path);
  });
  registrar.handle(IPC.invoke.remoteHostSessions, async (request: unknown) => {
    return { sessions: await getBoot().sessions(hostKey(object(request))) };
  });
  registrar.handle(IPC.invoke.remoteHostRegisterProject, async (request: unknown) => {
    const input = object(request);
    const key = hostKey(input);
    const path = text(input.path, "path", 4096);
    if (!isAbsoluteHostPath(path)) invalid("path");
    return { project: await getBoot().registerProject(key, path) };
  });
  registrar.handle(IPC.invoke.remoteHostCreateSession, async (request: unknown) => {
    const input = object(request);
    const key = hostKey(input);
    const projectId = input.projectId === undefined ? undefined : text(input.projectId, "projectId", 256);
    const title = input.title === undefined ? undefined : text(input.title, "title", 200);
    if (input.mode !== undefined && !(RACP_SESSION_MODES as readonly unknown[]).includes(input.mode)) invalid("mode");
    if (input.permissionMode !== undefined && !(RACP_PERMISSION_MODES as readonly unknown[]).includes(input.permissionMode)) invalid("permissionMode");
    const parsed: RemoteHostCreateSessionRequest = {
      hostKey: key,
      ...(projectId ? { projectId } : {}),
      ...(title ? { title } : {}),
      ...(input.mode ? { mode: input.mode as RemoteHostCreateSessionRequest["mode"] } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode as RemoteHostCreateSessionRequest["permissionMode"] } : {}),
    };
    return { session: await getBoot().createSession(parsed) };
  });
}
