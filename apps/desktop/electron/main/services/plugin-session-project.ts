import { knownProjectGroups, pluginWorkspaceInfo, refreshProjectGroups, type GroupHost } from "../workspace-roots";
import type { PluginRuntime } from "../plugin-runtime";
import type { PluginViewHost } from "../plugin-view-host";

type SessionReader = { call: (method: string, params: unknown) => Promise<unknown> };

/** A docked editor resolves its owner once, never from the visible workspace. */
export function createFileManagerWorkspaceResolver(
  getHost: () => GroupHost | null,
  getSidecar: () => SessionReader | null,
) {
  const paths = new WeakMap<{ sessionId: string }, Promise<string | null>>();
  return async (page: { sessionId: string }) => {
    let pending = paths.get(page);
    if (!pending) {
      const { sessionId } = page;
      const host = getHost();
      const native = sessionId.startsWith("native-pi:");
      const reader = native ? getSidecar() : host;
      if (!reader || sessionId.startsWith("remote:")) throw new Error("File Manager session unavailable");
      pending = (async () => {
        const result = await reader.call(native ? "native.session.get" : "session.get", { id: sessionId, messageLimit: 1 });
        const session = (result as { session?: { projectPath?: string | null; source?: string } } | null)?.session;
        if (!session || session.source === "remote" || session.projectPath?.startsWith("remote-project:")) {
          throw new Error("File Manager session unavailable");
        }
        if (session.projectPath && knownProjectGroups() === null) await refreshProjectGroups(host);
        return session.projectPath?.trim() || null;
      })();
      paths.set(page, pending);
    }
    try {
      const projectPath = await pending;
      const info = pluginWorkspaceInfo(projectPath);
      const primary = info?.roots?.find((root) => root.primary);
      return {
        projectPath,
        workspace: info && primary ? { ...info, path: primary.path, name: primary.name } : info,
      };
    } catch (error) {
      if (paths.get(page) === pending) paths.delete(page);
      throw error;
    }
  };
}

export function createFileManagerPanelBridge({
  getViews,
  resolveWorkspace,
  isActive,
  invoke,
}: {
  getViews: () => Pick<PluginViewHost, "fileManagerPageForSender" | "isFileManagerPageVisible">;
  resolveWorkspace: ReturnType<typeof createFileManagerWorkspaceResolver>;
  isActive: (pluginId: string, projectPath: string | null) => boolean;
  invoke: PluginRuntime["invokePanelBridge"];
}): PluginRuntime["invokePanelBridge"] {
  return async (pluginId, channel, payload, context) => {
    const senderId = context?.senderId;
    if (senderId === undefined || (channel !== "workspace.get" && !channel.startsWith("fm."))) {
      return invoke(pluginId, channel, payload, context);
    }
    const views = getViews();
    const page = views.fileManagerPageForSender(senderId);
    if (!page) return invoke(pluginId, channel, payload, context);
    if (page.retired) throw new Error("File Manager session unavailable");
    const { workspace, projectPath } = await resolveWorkspace(page);
    if (page.retired || views.fileManagerPageForSender(senderId) !== page || !isActive(pluginId, projectPath)) {
      throw new Error("File Manager session unavailable");
    }
    // A detached page can still tick in Electron; it must not take over the watch root.
    if (channel === "fm.watch" && !views.isFileManagerPageVisible(senderId)) return { ok: false };
    return invoke(pluginId, channel, payload, { ...context, fileManagerWorkspace: workspace });
  };
}

/** Resolve scope from durable metadata, including sessions with no live runtime. */
export function createPluginSessionProjectResolver(
  getHost: () => GroupHost | null,
): (sessionId: string) => Promise<string | null> {
  return async (sessionId) => {
    const host = getHost();
    if (!host?.isAvailable()) return null;
    try {
      const result = (await host.call(
        "session.get",
        { id: sessionId, messageLimit: 1 },
        5_000,
      )) as {
        session?: { projectPath?: string | null } | null;
      } | null;
      if (getHost() !== host || !host.isAvailable()) return null;
      const path = result?.session?.projectPath;
      return typeof path === "string" && path.trim() ? path : null;
    } catch {
      // Missing/invalid metadata and unavailable hosts never widen activation scope.
      return null;
    }
  };
}
