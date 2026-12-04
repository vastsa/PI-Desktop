import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { normalizeProjectPath, parseFileLineReference, type FileLineReference } from "@pi-desktop/shared";
import type { HostProcess } from "./host-process";
import type { PluginRuntime } from "./plugin-runtime";
import type { PluginViewHost } from "./plugin-view-host";
import type { PluginSessionContext } from "./services/plugin-session-context";
import type { createFileManagerWorkspaceResolver } from "./services/plugin-session-project";
import { resolveBuiltinPluginsDir } from "./module-path.ts";
import { projectFolderPaths } from "./workspace-roots.ts";

const FILE_MANAGER_ID = "pi.file-manager";

type LoadedPlugin = NonNullable<ReturnType<PluginRuntime["getLoaded"]>>;

export function canUseFileLineView(loaded: LoadedPlugin | undefined): loaded is LoadedPlugin {
  if (!loaded || loaded.development || loaded.disposing || !isAbsolute(loaded.path) ||
      !loaded.permissions.has("fs.read") || !loaded.permissions.has("ui.view")) return false;
  const bundled = resolveBuiltinPluginsDir();
  return bundled !== null && resolve(loaded.path) === resolve(bundled, FILE_MANAGER_ID);
}

type FileLineBridge = {
  plugins: Pick<PluginRuntime, "getLoaded">;
  pluginViews: Pick<PluginViewHost, "fileManagerPageForSender" | "isFileManagerPageVisible">;
  pluginSession: Pick<PluginSessionContext, "snapshot">;
  pluginActiveInProject: (pluginId: string, projectPath: string | null) => boolean;
  getHost: () => Pick<HostProcess, "call"> | null;
  resolveWorkspace: ReturnType<typeof createFileManagerWorkspaceResolver>;
  publish: (selection: { sessionId: string; reference: FileLineReference }) => void;
};

export async function addFileLinesFromView(
  pluginId: string,
  senderId: number | undefined,
  payload: unknown,
  bridge: FileLineBridge,
): Promise<{ ok: true }> {
  const reference = parseFileLineReference(payload);
  if (!reference) throw new Error("Invalid file line selection.");
  if (senderId === undefined) throw new Error("The File Manager view or target session is no longer active.");
  const currentTarget = () => {
    const loaded = bridge.plugins.getLoaded(pluginId);
    const selected = bridge.pluginSession.snapshot();
    const page = bridge.pluginViews.fileManagerPageForSender(senderId);
    if (
      pluginId !== FILE_MANAGER_ID || !selected?.projectPath || !isAbsolute(selected.projectPath) ||
      !isAbsolute(reference.workspace) || !canUseFileLineView(loaded) ||
      !page || page.retired || page.sessionId !== selected.sessionId ||
      !bridge.pluginViews.isFileManagerPageVisible(senderId) ||
      !bridge.pluginActiveInProject(pluginId, selected.projectPath)
    ) return null;
    return { loaded, page, selected };
  };
  const target = currentTarget();
  if (!target) throw new Error("The File Manager view or target session is no longer active.");

  const host = bridge.getHost();
  if (!host) {
    throw Object.assign(new Error("HOST_UNAVAILABLE: The Host is unavailable. Try adding the selection again when it reconnects."), {
      code: "HOST_UNAVAILABLE",
    });
  }
  const { projectPath, workspace } = await bridge.resolveWorkspace(target.page);
  if (
    !projectPath || !workspace ||
    normalizeProjectPath(projectPath) !== normalizeProjectPath(target.selected.projectPath) ||
    normalizeProjectPath(workspace.path) !== normalizeProjectPath(reference.workspace)
  ) throw new Error("The File Manager workspace or target session is no longer active.");
  if (!fileLinePathInProject(reference.path, projectPath)) {
    throw new Error("The file selection is outside the active project.");
  }
  const registry = await host.call<{
    plugins: Array<{ id: string; enabled: boolean; version: string; source: string; path?: string }>;
  }>("plugins.list", undefined, 5_000);
  if (!registry?.plugins.some(item => item.id === pluginId && item.enabled && item.source === "builtin" &&
      item.version === target.loaded.manifest.version && item.path && isAbsolute(item.path) &&
      resolve(item.path) === resolve(target.loaded.path))) {
    throw new Error("The File Manager is not enabled in the Host registry.");
  }
  const current = currentTarget();
  if (
    bridge.getHost() !== host || !current || current.loaded !== target.loaded ||
    current.page !== target.page || current.selected.sessionId !== target.selected.sessionId ||
    current.selected.projectPath !== target.selected.projectPath
  ) throw new Error("The File Manager or target session is no longer active.");
  if (!fileLinePathInProject(reference.path, projectPath)) {
    throw new Error("The file selection is outside the active project.");
  }

  bridge.publish({ sessionId: target.selected.sessionId, reference });
  return { ok: true };
}

export function fileLinePathInProject(path: string, projectPath: string | null): boolean {
  return fileLineReadPath(path, projectPath) !== undefined;
}

/** Canonicalize the root spelling only. Read still checks the entire child path. */
export function fileLineReadPath(path: string, projectPath: string | null): string | undefined {
  if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || /[\0\r\n]/.test(path)) return undefined;
  const contains = (base: string, candidate: string) => {
    const child = relative(base, candidate);
    return child !== "" && child !== ".." && !/^\.\.[/\\]/.test(child) && !isAbsolute(child);
  };
  try {
    const target = realpathSync(path);
    for (const root of projectFolderPaths(projectPath)) {
      if (!isAbsolute(root) || !contains(root, path)) continue;
      const canonicalRoot = realpathSync(root);
      if (contains(canonicalRoot, target)) return join(canonicalRoot, relative(root, path));
    }
  } catch {
    // Missing or inaccessible files cannot create a saved-file reference.
    return undefined;
  }
}
