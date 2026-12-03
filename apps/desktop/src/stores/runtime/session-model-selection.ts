import type { SessionModelConfiguration } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { mergeModelSwitchStatus } from "../../lib/model-switch-status";
import { sessionIsArchived, sessionIsPinned } from "../../lib/sidebar-preferences";
import type { StoreAccess } from "../slices/types";
import type { SessionCoordination } from "./session-coordination";
import type { SessionRuntime } from "./session-runtime";

type ModelSelectionDependencies = StoreAccess & {
  runtime: SessionRuntime;
} & Pick<SessionCoordination, "flushPendingSessionConfiguration">;

/** Save first, then project delivery only into the runtime turn that owns it. */
export async function configureSessionModel(
  { get, set, runtime, flushPendingSessionConfiguration }: ModelSelectionDependencies,
  sessionId: string,
  config: SessionModelConfiguration,
): Promise<void> {
  const turnId = get().agentStatuses[sessionId]?.currentTurnId;
  const writes = runtime.sessionConfigurationFlushes;
  const previous = writes.get(sessionId);
  const write = (async () => {
    // Reserve the shared configuration slot before doing I/O. A terminal
    // flush must read the deferred policy only after this save settles.
    await previous?.catch(() => undefined);
    const result = await api.configureSessionModel(sessionId, config);
    const deferred = runtime.pendingSessionConfigurations.get(sessionId);
    const policy = deferred && {
      mode: deferred.mode,
      ...(deferred.permissionMode !== undefined ? { permissionMode: deferred.permissionMode } : {}),
      ...(deferred.fastMode !== undefined ? { fastMode: deferred.fastMode } : {}),
    };
    if (policy) runtime.pendingSessionConfigurations.set(sessionId, policy);

    set((state) => {
      const status = state.agentStatuses[sessionId];
      const selection = result.modelSwitch;
      const ownsTurn = selection && state.runningSessions[sessionId] &&
        status?.currentTurnId === selection.turnId && (!turnId || turnId === selection.turnId);
      return {
        sessions: state.sessions.map((session) => session.id === sessionId
          ? {
              ...result.session,
              ...policy,
              pinned: sessionIsPinned(sessionId, state.sessionMeta),
              archived: sessionIsArchived(sessionId, state.sessionMeta),
            }
          : session),
        ...(ownsTurn ? { agentStatuses: { ...state.agentStatuses,
          [sessionId]: { ...status, modelSwitch: mergeModelSwitchStatus(status.modelSwitch, selection) },
        } } : {}),
      };
    });
  })();
  // Terminal event handlers join the slot without observing save errors. The
  // initiating action still receives the rejection and reports it to the user.
  const settled = write.then(() => undefined, () => undefined);
  writes.set(sessionId, settled);
  try {
    await write;
  } finally {
    if (writes.get(sessionId) === settled) {
      writes.delete(sessionId);
      await flushPendingSessionConfiguration(sessionId);
    }
  }
}
