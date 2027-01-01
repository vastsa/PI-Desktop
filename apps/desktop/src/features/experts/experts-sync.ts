/**
 * Live synchronization between plugin lifecycle changes, active workspace
 * changes, and Session Expert UI state (catalog, resolution status, and
 * durable confirmation cards across restarts).
 *
 * Single owner of catalog refresh (startup, `activeProjectPath` change,
 * `IPC.event.expertsChanged`, and expert-relevant `onPluginChanged`).
 * Session-switch refreshes live solely in `session-slice.ts` (`selectSession`).
 */
import { IPC } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { useExpertsStore } from "./experts-store";

const EXPERT_RELEVANT_PLUGIN_REASONS = new Set([
  "enable",
  "disable",
  "uninstall",
  "reload",
  "install",
  "loadDev",
  "scope",
  "hostRestart",
  "restore",
  "locale",
]);

export function isExpertRelevantPluginChange(reason?: string): boolean {
  if (!reason) return false;
  return EXPERT_RELEVANT_PLUGIN_REASONS.has(reason) || reason.startsWith("market.");
}

function currentProjectPath(state: ReturnType<typeof useAppStore.getState>): string | null {
  return state.activeProjectPath ?? state.workspace?.path ?? null;
}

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
    void useExpertsStore.getState().refreshCatalog(currentProjectPath(app));
    refreshActiveSession(app.activeSessionId);
  };

  refreshAll();
  const offPlugin = api.onPluginChanged((event) => {
    if (!isExpertRelevantPluginChange(event?.reason)) return;
    refreshAll();
  });
  const offExperts = window.piDesktop?.on
    ? window.piDesktop.on(IPC.event.expertsChanged, refreshAll)
    : () => undefined;

  let lastProjectPath = currentProjectPath(useAppStore.getState());
  const offStore = useAppStore.subscribe((state) => {
    const nextProjectPath = currentProjectPath(state);
    if (nextProjectPath !== lastProjectPath) {
      lastProjectPath = nextProjectPath;
      void useExpertsStore.getState().refreshCatalog(nextProjectPath);
    }
  });

  return () => {
    offPlugin();
    offExperts();
    offStore();
  };
}
