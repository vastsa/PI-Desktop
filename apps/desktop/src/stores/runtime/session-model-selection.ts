import type { SessionModelConfiguration, SessionSummary } from "@pi-desktop/shared";
import { applyOptimisticSessionConfiguration } from "../../lib/session-thinking";
import { api } from "../../lib/api";
import { mergeModelSwitchStatus } from "../../lib/model-switch-status";
import { sessionIsArchived, sessionIsPinned } from "../../lib/sidebar-preferences";
import type { StoreAccess } from "../slices/types";
import type { SessionCoordination } from "./session-coordination";
import type { SessionRuntime } from "./session-runtime";

type ModelSelectionDependencies = StoreAccess & {
  runtime: SessionRuntime;
} & Pick<SessionCoordination, "flushPendingSessionConfiguration">;

const MODEL_FIELDS = ["providerId", "modelId", "thinkingLevel", "supportsReasoning", "supportsVision", "supportedThinkingLevels"] as const;

/** Copy the model-owned fields of `source` onto `target`, dropping ones `source` lacks. */
function restoreModelFields<T extends Pick<SessionSummary, (typeof MODEL_FIELDS)[number]>>(target: T, source: Pick<SessionSummary, (typeof MODEL_FIELDS)[number]>): T {
  const next = { ...target };
  for (const field of MODEL_FIELDS) {
    if (source[field] === undefined) delete next[field];
    else (next as Record<string, unknown>)[field] = source[field];
  }
  return next;
}

/** Save first, then project delivery only into the runtime turn that owns it. */
export async function configureSessionModel(
  { get, set, runtime, flushPendingSessionConfiguration }: ModelSelectionDependencies,
  sessionId: string,
  config: SessionModelConfiguration,
): Promise<void> {
  const turnId = get().agentStatuses[sessionId]?.currentTurnId;
  // Show the choice at once so dependent edits (thinking level) build on it
  // instead of the pre-click model while the save and delivery settle.
  const before = get().sessions.find((session) => session.id === sessionId);
  const optimistic = {
    providerId: config.providerId,
    modelId: config.modelId,
    ...(config.thinkingLevel !== undefined ? { thinkingLevel: config.thinkingLevel } : {}),
  };
  set((state) => ({
    sessions: state.sessions.map((session) => session.id === sessionId
      ? applyOptimisticSessionConfiguration(session, optimistic)
      : session),
  }));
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
      // A newer pick queued behind this save keeps its optimistic model.
      const superseded = writes.get(sessionId) !== settled;
      return {
        sessions: state.sessions.map((session) => {
          if (session.id !== sessionId) return session;
          const saved = {
            ...result.session,
            ...policy,
            // The mode picker owns the pending selection until the policy flush.
            mode: result.session.mode,
            pinned: sessionIsPinned(sessionId, state.sessionMeta),
            archived: sessionIsArchived(sessionId, state.sessionMeta),
          };
          return superseded ? restoreModelFields(saved, session) : saved;
        }),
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
  } catch (error) {
    // Restore the pre-click model unless a newer choice already replaced it.
    if (before) {
      set((state) => ({
        sessions: state.sessions.map((session) => session.id === sessionId &&
          session.providerId === optimistic.providerId && session.modelId === optimistic.modelId &&
          (optimistic.thinkingLevel === undefined || session.thinkingLevel === optimistic.thinkingLevel)
          ? restoreModelFields(session, before)
          : session),
      }));
    }
    throw error;
  } finally {
    if (writes.get(sessionId) === settled) {
      writes.delete(sessionId);
      await flushPendingSessionConfiguration(sessionId);
    }
  }
}
