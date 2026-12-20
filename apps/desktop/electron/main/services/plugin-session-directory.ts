import { lstat, mkdir } from "node:fs/promises";
import { join, relative } from "node:path";
import type { PluginSessionDirectory } from "@pi-desktop/plugin-sdk";
import type { HostProcess } from "../host-process";
import type { PluginSessionContext } from "./plugin-session-context";

type Dependencies = {
  dataDir: string;
  getHost: () => Pick<HostProcess, "call" | "isAvailable"> | null;
  pluginSession: Pick<PluginSessionContext, "snapshot" | "getSelectionRevision">;
  pluginActiveInProject: (pluginId: string, projectPath: string | null) => boolean;
};

async function ensureDirectory(path: string) {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return (await lstat(path)).isDirectory();
}

export function createPluginSessionDirectory({ dataDir, getHost, pluginSession, pluginActiveInProject }: Dependencies) {
  return async (pluginId: string): Promise<PluginSessionDirectory | null> => {
    const selection = pluginSession.snapshot();
    const host = getHost();
    if (!selection || !host?.isAvailable()) return null;
    const { sessionId, projectPath } = selection;
    if (!/^[\w-]{1,128}$/.test(sessionId) || projectPath?.startsWith("remote-project:")) return null;
    const revision = pluginSession.getSelectionRevision();
    const current = () => revision === pluginSession.getSelectionRevision() && getHost() === host &&
      host.isAvailable() && pluginActiveInProject(pluginId, projectPath);
    if (!current()) return null;
    const { session } = await host.call<{ session?: { projectPath?: string | null } }>(
      "session.getMetadata", { id: sessionId }, 5_000,
    );
    if (!current() || !session || (session.projectPath?.trim() || null) !== projectPath) return null;
    const { path } = await host.call<{ path: string }>("session.getScratchPath", { sessionId }, 5_000);
    const parent = join(dataDir, "scratch");
    if (!current() || !path || relative(parent, path) !== sessionId) return null;
    if (!await ensureDirectory(parent) || !current() || !await ensureDirectory(path) || !current()) return null;
    return { sessionId, projectPath, path };
  };
}
