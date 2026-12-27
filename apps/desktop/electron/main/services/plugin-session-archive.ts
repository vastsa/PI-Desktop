import { IPC } from "@pi-desktop/shared";
import { setSessionArchivedInSidebarBackup } from "../sidebar-preferences";

type ArchiveHost = {
  call: <T = unknown>(method: string, input: Record<string, unknown>) => Promise<T>;
};

/** Persist a plugin archive change before announcing it to renderer windows. */
export function createPluginSessionArchiveService({
  dataDir,
  getHost,
  sendToRenderer,
}: {
  dataDir: string;
  getHost: () => ArchiveHost | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
}) {
  return async (pluginId: string, input: Record<string, unknown>) => {
    const host = getHost();
    if (!host) throw Object.assign(new Error("host unavailable"), { code: "UNSUPPORTED" });
    const sessionId = typeof input.sessionId === "string" ? input.sessionId : "";
    const archived = input.archived === true;
    const result = await host.call<{ session?: { updatedAt?: unknown } }>("session.get", {
      id: sessionId,
      messageLimit: 1,
    });
    if (!result.session) {
      throw Object.assign(new Error(`session ${sessionId} was not found`), { code: "NOT_FOUND" });
    }
    const updated = setSessionArchivedInSidebarBackup(dataDir, sessionId, archived, result.session.updatedAt);
    if (updated) {
      sendToRenderer(IPC.event.sessionsChanged, {
        reason: "plugin.session.setArchived",
        pluginId,
        sessionId,
        archived,
      });
    }
    return { sessionId, archived, updated };
  };
}
