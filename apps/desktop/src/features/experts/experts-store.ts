/**
 * Renderer state for Session Experts, declarative business confirmations
 * (`requestConfirmation`), and the pure per-window in-memory New Task Draft (D2, D6, D8).
 */
import { create } from "zustand";
import {
  resolveBaseModeForExpert,
  type BaseMode,
  type ExpertCatalogEntry,
  type ExpertConfirmationRequest,
  type ExpertConfirmationStatus,
  type ExpertResolutionStatus,
  type SessionExpertBinding,
} from "@pi-desktop/shared";
import { expertsApi } from "./experts-api";

const TERMINAL_CONFIRMATION_STATUSES = new Set<ExpertConfirmationStatus>([
  "resolved",
  "cancelled",
  "interrupted",
]);

function isTerminalConfirmation(status: ExpertConfirmationStatus): boolean {
  return TERMINAL_CONFIRMATION_STATUSES.has(status);
}

/**
 * Merge a host confirmation snapshot with existing renderer-side records:
 * - Never regress a terminal status (`resolved`, `cancelled`, `interrupted`) back to `pending`.
 * - Preserve newly arrived live events that are not yet present in the snapshot.
 */
export function mergeConfirmations(
  existing: readonly ExpertConfirmationRequest[],
  incoming: readonly ExpertConfirmationRequest[],
): ExpertConfirmationRequest[] {
  if (existing.length === 0) return [...incoming];
  const existingById = new Map<string, ExpertConfirmationRequest>();
  for (const item of existing) existingById.set(item.confirmationId, item);
  const incomingIds = new Set<string>();
  const mergedFromIncoming: ExpertConfirmationRequest[] = [];
  for (const item of incoming) {
    incomingIds.add(item.confirmationId);
    const prev = existingById.get(item.confirmationId);
    if (prev && isTerminalConfirmation(prev.status) && !isTerminalConfirmation(item.status)) {
      mergedFromIncoming.push(prev);
    } else {
      mergedFromIncoming.push(item);
    }
  }
  const liveOnly = existing.filter((item) => !incomingIds.has(item.confirmationId));
  return [...liveOnly, ...mergedFromIncoming];
}

let catalogSeq = 0;
const confirmSeqBySession = new Map<string, number>();
const resolveSeqBySession = new Map<string, number>();

export type NewTaskDraftScope =
  | { kind: "project"; projectPath: string }
  | { kind: "temporary" };

export type NewTaskDraftState = {
  /** Whether the user is currently composing an unsent New Task Draft (no DB row yet). */
  active: boolean;
  /** Target ownership decided by entry point (top unified button / project `+` / Temporary). */
  scope: NewTaskDraftScope;
  /** Isolated git worktree option for the upcoming session. */
  isolated: boolean;
  /** Base Mode chosen on the draft (`agent` | `ptc`). */
  baseMode: BaseMode;
  /** Optional latest Expert selected on the draft; locked upon first send. */
  selectedExpert: SessionExpertBinding | null;
};

type ExpertsStoreState = {
  catalog: ExpertCatalogEntry[];
  catalogProjectPath: string | null;
  resolutions: Record<string, ExpertResolutionStatus | null>;
  confirmationsBySession: Record<string, ExpertConfirmationRequest[]>;
  dismissedInterruptedBySession: Record<string, string[]>;
  draft: NewTaskDraftState;

  refreshCatalog: (projectPath?: string | null) => Promise<void>;
  refreshSessionExpert: (sessionId: string, binding?: SessionExpertBinding | null) => Promise<ExpertResolutionStatus | null>;
  refreshConfirmations: (sessionId: string) => Promise<void>;
  upsertConfirmation: (record: ExpertConfirmationRequest) => void;
  markConfirmationResolved: (
    sessionId: string,
    confirmationId: string,
    status: "resolved" | "interrupted" | "cancelled",
    selectedActionId?: string,
    note?: string,
  ) => void;
  dismissInterruptedConfirmation: (sessionId: string, confirmationId: string) => void;
  clearInterruptedForSession: (sessionId: string) => void;
  pruneSession: (sessionId: string) => void;
  hasPendingConfirmation: (sessionId: string | null | undefined) => boolean;

  /** Enter or retarget pure in-memory New Task Draft (preserves composer text!). */
  openDraft: (
    scope: NewTaskDraftScope,
    options?: { isolated?: boolean; defaultBaseMode?: BaseMode },
  ) => void;
  setDraftScope: (scope: NewTaskDraftScope) => void;
  setDraftBaseMode: (baseMode: BaseMode) => void;
  setDraftIsolated: (isolated: boolean) => void;
  setDraftExpert: (expert: ExpertCatalogEntry | null) => void;
  leaveDraft: () => void;
  clearDraftAfterSend: (defaultBaseMode?: BaseMode) => void;
};

const initialDraft: NewTaskDraftState = {
  active: false,
  scope: { kind: "temporary" },
  isolated: false,
  baseMode: "agent",
  selectedExpert: null,
};

export const useExpertsStore = create<ExpertsStoreState>((set, get) => ({
  catalog: [],
  catalogProjectPath: null,
  resolutions: {},
  confirmationsBySession: {},
  dismissedInterruptedBySession: {},
  draft: { ...initialDraft },

  refreshCatalog: async (projectPath = null) => {
    const seq = ++catalogSeq;
    try {
      const experts = await expertsApi.listLatest(projectPath);
      if (seq !== catalogSeq) return;
      set((state) => {
        const selected = state.draft.selectedExpert;
        const match = selected
          ? experts.find(
              (entry) =>
                entry.pluginId === selected.pluginId &&
                entry.expertId === selected.expertId,
            )
          : undefined;
        const scope = state.draft.scope;
        const draftProject = scope.kind === "project" ? scope.projectPath : null;
        if (!selected || !state.draft.active || draftProject !== projectPath) {
          return { catalog: experts, catalogProjectPath: projectPath ?? null };
        }
        if (!match) {
          return {
            catalog: experts,
            catalogProjectPath: projectPath ?? null,
            draft: { ...state.draft, selectedExpert: null },
          };
        }
        const nextBaseMode = resolveBaseModeForExpert(state.draft.baseMode, match.baseModes);
        if (
          match.latestVersion === selected.boundVersion &&
          nextBaseMode === state.draft.baseMode
        ) {
          return { catalog: experts, catalogProjectPath: projectPath ?? null };
        }
        return {
          catalog: experts,
          catalogProjectPath: projectPath ?? null,
          draft: {
            ...state.draft,
            baseMode: nextBaseMode,
            selectedExpert: {
              ...selected,
              boundVersion: match.latestVersion,
            },
          },
        };
      });
    } catch {
      // Preserve existing catalog on transient IPC failure; never wipe.
    }
  },

  refreshSessionExpert: async (sessionId, binding) => {
    if (!sessionId) return null;
    const seq = (resolveSeqBySession.get(sessionId) ?? 0) + 1;
    resolveSeqBySession.set(sessionId, seq);
    if (!binding) {
      set((state) => ({ resolutions: { ...state.resolutions, [sessionId]: null } }));
      return null;
    }
    try {
      const resolution = await expertsApi.resolve({ sessionId, binding });
      if (resolveSeqBySession.get(sessionId) !== seq) return null;
      set((state) => ({ resolutions: { ...state.resolutions, [sessionId]: resolution } }));
      return resolution;
    } catch {
      return null;
    }
  },

  refreshConfirmations: async (sessionId) => {
    if (!sessionId || sessionId.startsWith("native-pi:") || sessionId.startsWith("remote:")) return;
    const seq = (confirmSeqBySession.get(sessionId) ?? 0) + 1;
    confirmSeqBySession.set(sessionId, seq);
    try {
      const list = await expertsApi.listConfirmations(sessionId);
      if (confirmSeqBySession.get(sessionId) !== seq) return;
      set((state) => ({
        confirmationsBySession: {
          ...state.confirmationsBySession,
          [sessionId]: mergeConfirmations(state.confirmationsBySession[sessionId] ?? [], list),
        },
      }));
    } catch {
      // Non-destructive on transient IPC failure.
    }
  },

  upsertConfirmation: (record) => {
    set((state) => {
      const existing = state.confirmationsBySession[record.sessionId] ?? [];
      const prev = existing.find((c) => c.confirmationId === record.confirmationId);
      if (prev && isTerminalConfirmation(prev.status) && !isTerminalConfirmation(record.status)) {
        return {};
      }
      const filtered = existing.filter((c) => c.confirmationId !== record.confirmationId);
      return {
        confirmationsBySession: {
          ...state.confirmationsBySession,
          [record.sessionId]: [record, ...filtered],
        },
      };
    });
  },

  markConfirmationResolved: (sessionId, confirmationId, status, selectedActionId, note) => {
    set((state) => {
      const existing = state.confirmationsBySession[sessionId];
      if (!existing) return {};
      return {
        confirmationsBySession: {
          ...state.confirmationsBySession,
          [sessionId]: existing.map((c) =>
            c.confirmationId === confirmationId
              ? {
                  ...c,
                  status,
                  ...(selectedActionId !== undefined ? { selectedActionId } : {}),
                  ...(note !== undefined ? { note } : {}),
                  resolvedAt: new Date().toISOString(),
                }
              : c,
          ),
        },
      };
    });
  },

  dismissInterruptedConfirmation: (sessionId, confirmationId) => {
    if (!sessionId || !confirmationId) return;
    set((state) => {
      const existing = state.dismissedInterruptedBySession[sessionId] ?? [];
      if (existing.includes(confirmationId)) return {};
      return {
        dismissedInterruptedBySession: {
          ...state.dismissedInterruptedBySession,
          [sessionId]: [...existing, confirmationId],
        },
      };
    });
  },

  clearInterruptedForSession: (sessionId) => {
    if (!sessionId) return;
    set((state) => {
      const existing = state.confirmationsBySession[sessionId];
      const hasInterrupted = existing?.some((c) => c.status === "interrupted") === true;
      const hasDismissed = sessionId in state.dismissedInterruptedBySession;
      if (!hasInterrupted && !hasDismissed) return {};
      const nextConfirmations = hasInterrupted
        ? {
            ...state.confirmationsBySession,
            [sessionId]: existing!.filter((c) => c.status !== "interrupted"),
          }
        : state.confirmationsBySession;
      let nextDismissed = state.dismissedInterruptedBySession;
      if (hasDismissed) {
        nextDismissed = { ...state.dismissedInterruptedBySession };
        delete nextDismissed[sessionId];
      }
      return {
        confirmationsBySession: nextConfirmations,
        dismissedInterruptedBySession: nextDismissed,
      };
    });
  },

  pruneSession: (sessionId) => {
    if (!sessionId) return;
    confirmSeqBySession.delete(sessionId);
    resolveSeqBySession.delete(sessionId);
    set((state) => {
      const hasRes = sessionId in state.resolutions;
      const hasConf = sessionId in state.confirmationsBySession;
      const hasDismissed = sessionId in state.dismissedInterruptedBySession;
      if (!hasRes && !hasConf && !hasDismissed) return {};
      const resolutions = { ...state.resolutions };
      delete resolutions[sessionId];
      const confirmationsBySession = { ...state.confirmationsBySession };
      delete confirmationsBySession[sessionId];
      const dismissedInterruptedBySession = { ...state.dismissedInterruptedBySession };
      delete dismissedInterruptedBySession[sessionId];
      return { resolutions, confirmationsBySession, dismissedInterruptedBySession };
    });
  },

  hasPendingConfirmation: (sessionId) => {
    if (!sessionId) return false;
    return (get().confirmationsBySession[sessionId] ?? []).some((c) => c.status === "pending");
  },

  openDraft: (scope, options) => {
    set((state) => ({
      draft: {
        ...state.draft,
        active: true,
        scope,
        isolated: options?.isolated ?? (scope.kind === "temporary" ? false : state.draft.isolated),
        baseMode:
          state.draft.active || state.draft.selectedExpert
            ? state.draft.baseMode
            : (options?.defaultBaseMode ?? state.draft.baseMode),
      },
    }));
  },

  setDraftScope: (scope) => {
    set((state) => ({
      draft: {
        ...state.draft,
        scope,
        isolated: scope.kind === "temporary" ? false : state.draft.isolated,
      },
    }));
  },

  setDraftBaseMode: (baseMode) => {
    set((state) => ({ draft: { ...state.draft, baseMode } }));
  },

  setDraftIsolated: (isolated) => {
    set((state) => ({
      draft: { ...state.draft, isolated: state.draft.scope.kind === "project" ? isolated : false },
    }));
  },

  setDraftExpert: (expert) => {
    set((state) => {
      if (!expert) {
        return { draft: { ...state.draft, selectedExpert: null } };
      }
      const preferred =
        expert.baseModes.preferred && expert.baseModes.allowed.includes(expert.baseModes.preferred)
          ? expert.baseModes.preferred
          : undefined;
      const nextBaseMode = preferred ?? resolveBaseModeForExpert(state.draft.baseMode, expert.baseModes);
      return {
        draft: {
          ...state.draft,
          baseMode: nextBaseMode,
          selectedExpert: {
            pluginId: expert.pluginId,
            expertId: expert.expertId,
            boundVersion: expert.latestVersion,
          },
        },
      };
    });
  },

  leaveDraft: () => {
    set((state) => (state.draft.active ? { draft: { ...state.draft, active: false } } : {}));
  },

  clearDraftAfterSend: (defaultBaseMode = "agent") => {
    set({
      draft: {
        ...initialDraft,
        baseMode: defaultBaseMode,
      },
    });
  },
}));
