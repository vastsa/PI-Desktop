/**
 * Live synchronization between plugin lifecycle changes, active session
 * changes, and Session Expert UI state (catalog, resolution status, and
 * durable confirmation cards across restarts).
 */
import { IPC } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { useExpertsStore } from "./experts-store";

export function startExpertsSync(): () => void {
  const refreshActiveSession = (sessionId: string | undefined) => {
    if (!sessionId) return;
    const app = useAppStore.getState();
    const experts = useExpertsStore.getState();
    const active = app.sessions.find((s) => s.id === sessionId);
    if (active?.expert) {
      void experts.refreshSessionExpert(active.id, active.expert);
      void experts.refreshConfirmations(sessionId);
    }
  };

  const refreshAll = () => {
    const app = useAppStore.getState();
    const projectPath = app.activeProjectPath ?? app.workspace?.path ?? null;
    void useExpertsStore.getState().refreshCatalog(projectPath);
    refreshActiveSession(app.activeSessionId);
  };

  refreshAll();
  const offPlugin = api.onPluginChanged(refreshAll);
  const offExperts = window.piDesktop?.on
    ? window.piDesktop.on(IPC.event.expertsChanged, refreshAll)
    : () => undefined;
  let lastSessionId = useAppStore.getState().activeSessionId;
  let lastSessionCount = useAppStore.getState().sessions.length;
  const offStore = useAppStore.subscribe((state) => {
    if (state.activeSessionId !== lastSessionId || state.sessions.length !== lastSessionCount) {
      lastSessionId = state.activeSessionId;
      lastSessionCount = state.sessions.length;
      refreshActiveSession(state.activeSessionId);
    }
  });

  return () => {
    offPlugin();
    offExperts();
    offStore();
  };
}
