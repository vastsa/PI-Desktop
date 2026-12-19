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
  type ExpertResolutionStatus,
  type SessionExpertBinding,
} from "@pi-desktop/shared";
import { expertsApi } from "./experts-api";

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
  draft: { ...initialDraft },

  refreshCatalog: async (projectPath = null) => {
    try {
      const experts = await expertsApi.listLatest(projectPath);
      set({ catalog: experts, catalogProjectPath: projectPath ?? null });
    } catch {
      set({ catalog: [], catalogProjectPath: projectPath ?? null });
    }
  },

  refreshSessionExpert: async (sessionId, binding) => {
    if (!sessionId) return null;
    if (!binding) {
      set((state) => ({ resolutions: { ...state.resolutions, [sessionId]: null } }));
      return null;
    }
    try {
      const resolution = await expertsApi.resolve({ sessionId, binding });
      set((state) => ({ resolutions: { ...state.resolutions, [sessionId]: resolution } }));
      return resolution;
    } catch {
      return null;
    }
  },

  refreshConfirmations: async (sessionId) => {
    if (!sessionId || sessionId.startsWith("native-pi:") || sessionId.startsWith("remote:")) return;
    try {
      const list = await expertsApi.listConfirmations(sessionId);
      set((state) => ({
        confirmationsBySession: { ...state.confirmationsBySession, [sessionId]: list },
      }));
    } catch {
      // Non-destructive on transient IPC failure.
    }
  },

  upsertConfirmation: (record) => {
    set((state) => {
      const existing = state.confirmationsBySession[record.sessionId] ?? [];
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
