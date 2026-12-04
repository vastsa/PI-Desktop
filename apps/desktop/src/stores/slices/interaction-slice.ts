import i18n from "i18next";
import type {
  AskToolResolution,
  PlanResolveRequest,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import {
  dropAskDraft as removeAskDraft,
  headAsk,
  removeAsk,
  setAskDraft as applyAskDraft,
  type AskDraft,
} from "../../lib/pending-asks";
import {
  headPermission,
  removePermission,
} from "../../lib/pending-permissions";
import type { AppState } from "../app-state";
import type { InteractionRuntime } from "../runtime/interaction-runtime";
import type { SessionRuntime } from "../runtime/session-runtime";
import { resolveSettingsTab } from "../../lib/settings-search";
import type { StoreAccess } from "./types";

const PLAN_APPROVAL_TIMEOUT = "PLAN_APPROVAL_TIMEOUT";

/** The answering side no longer holds this request (already settled, expired
 * or its runtime is gone), so retrying the same card cannot succeed. */
const INTERACTION_REQUEST_GONE = new Set(["NOT_FOUND", "ASKTOOL_NOT_FOUND"]);

function interactionRequestGone(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && INTERACTION_REQUEST_GONE.has(code);
}
const TOAST_DURATION_MS = 4000;
const TOAST_ERROR_DURATION_MS = 8000;
const TOAST_STACK_LIMIT = 4;

export type InteractionSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  interactionRuntime: InteractionRuntime;
};

export function createInteractionSlice({
  get,
  set,
  runtime,
  interactionRuntime,
}: InteractionSliceDependencies): Pick<
  AppState,
  | "setPage"
  | "openSettings"
  | "closeSettings"
  | "setSettingsTab"
  | "setSettingsAnchor"
  | "canNavBack"
  | "canNavForward"
  | "navBack"
  | "navForward"
  | "resolvePermission"
  | "resolveAsk"
  | "setAskDraft"
  | "dropAskDraft"
  | "resolvePlan"
  | "showToast"
  | "dismissToast"
  | "dismissAssistantErrorMessage"
> {
  let pendingHistory: { entry: AppState["navStack"][number]; intent: number } | undefined;

  function historyDestination(direction: -1 | 1) {
    const state = get();
    // Rapid history actions compose from the pending destination. The visible
    // cursor is committed only once that conversation actually opens.
    const pendingIndex = pendingHistory && pendingHistory.entry.sessionId === state.selectingSessionId &&
      runtime.navigationIntentIsCurrent(pendingHistory.intent)
      ? state.navStack.indexOf(pendingHistory.entry) : -1;
    const from = pendingIndex < 0 ? state.navIndex : pendingIndex;
    for (let index = from + direction; index >= 0 && index < state.navStack.length; index += direction) {
      const entry = state.navStack[index];
      if (!entry.sessionId || !state.deletingSessionIds.has(entry.sessionId)) return { entry, index };
    }
  }

  function navigateHistory(direction: -1 | 1) {
    const destination = historyDestination(direction);
    if (!destination) return;
    const { index, entry } = destination;
    const intent = runtime.beginNavigationIntent();
    if (entry.page === "chat" && entry.sessionId) {
      pendingHistory = { entry, intent };
      void get().selectSession(entry.sessionId, { record: false, historyEntry: entry, navigationIntent: intent });
    } else {
      pendingHistory = undefined;
      set({ navIndex: index, page: entry.page });
    }
  }

  return {
    dismissAssistantErrorMessage: (messageId) => {
      if (!messageId) return;
      set((state) => ({
        dismissedAssistantErrorMessages: {
          ...state.dismissedAssistantErrorMessages,
          [messageId]: true,
        },
      }));
    },

    setPage: (page, opts) => {
      runtime.beginNavigationIntent();
      const record = opts?.record !== false;
      // Settings is a dialog over the page; a page navigation dismisses it,
      // exactly as leaving the former full-window Settings route did.
      set((state) => {
        if (!record) return { page, settingsOpen: false };
        const entry = {
          page,
          sessionId: page === "chat" ? state.activeSessionId : undefined,
        };
        const stack = state.navStack.slice(0, state.navIndex + 1);
        const last = stack[stack.length - 1];
        const same =
          last?.page === entry.page && last?.sessionId === entry.sessionId;
        const nextStack = same ? stack : [...stack, entry].slice(-50);
        return {
          page,
          settingsOpen: false,
          navStack: nextStack,
          navIndex: nextStack.length - 1,
        };
      });
    },

    setSettingsTab: (requested) => {
      // A destination id can arrive from outside this build's index — a native
      // menu, a capture scene, or a link written before the D684 split.
      // Resolving it here lands a retired id on its successor instead of
      // rendering an empty content pane.
      const settingsTab = resolveSettingsTab(requested);
      set((state) => ({
        settingsOpen: true,
        settingsTab,
        settingsTabNonce: state.settingsTabNonce + 1,
      }));
    },
    openSettings: (requested) => {
      if (requested !== undefined) {
        get().setSettingsTab(requested);
        return;
      }
      set({ settingsOpen: true });
    },
    closeSettings: () => set({ settingsOpen: false, settingsAnchor: null }),
    setSettingsAnchor: (settingsAnchor) => set({ settingsAnchor }),
    canNavBack: () => Boolean(historyDestination(-1)),
    canNavForward: () => Boolean(historyDestination(1)),
    navBack: () => navigateHistory(-1),
    navForward: () => navigateHistory(1),

    resolvePermission: async (sessionId, requestId, decision) => {
      const permission = headPermission(get().pendingPermissions, sessionId);
      if (!permission || permission.requestId !== requestId) return;
      const removeCard = () => set((state) => ({
        pendingPermissions: removePermission(
          state.pendingPermissions,
          sessionId,
          requestId,
        ),
      }));
      try {
        await api.resolvePermission({ requestId, decision });
      } catch (error) {
        // A transient failure keeps the card so the user can retry. A request
        // the Host no longer holds already ended with its tool call; retrying
        // can never succeed, so the stale card is dropped without an error.
        if (!interactionRequestGone(error)) throw error;
      }
      removeCard();
    },

    resolveAsk: async (sessionId, resolution: AskToolResolution) => {
      const ask = headAsk(get().pendingAsks, sessionId);
      if (!ask || ask.requestId !== resolution.requestId) return;
      const removeCard = () => set((state) => ({
        pendingAsks: removeAsk(
          state.pendingAsks,
          sessionId,
          resolution.requestId,
        ),
        askDrafts: removeAskDraft(state.askDrafts, resolution.requestId),
      }));
      try {
        await api.resolveAskTool(resolution);
      } catch (error) {
        if (!interactionRequestGone(error)) throw error;
      }
      removeCard();
    },

    setAskDraft: (requestId: string, draft: AskDraft) => {
      set((state) => ({
        askDrafts: applyAskDraft(state.askDrafts, requestId, draft),
      }));
    },

    dropAskDraft: (requestId: string) => {
      set((state) => ({
        askDrafts: removeAskDraft(state.askDrafts, requestId),
      }));
    },

    resolvePlan: async (resolution: PlanResolveRequest) => {
      const activeRequest = interactionRuntime.planResolutionRequests.get(
        resolution.proposalId,
      );
      if (activeRequest) return activeRequest;
      const pending = get().pendingPlans[resolution.sessionId];
      if (
        !pending ||
        pending.status !== "pending" ||
        pending.id !== resolution.proposalId
      ) {
        throw new Error(i18n.t("errors.planApprovalUnavailable"));
      }
      const request = (async () => {
        try {
          const result = await api.resolvePlan(resolution);
          // A later proposal may have arrived while this IPC reply was in flight.
          const checkpoint = get().planCheckpoints[resolution.sessionId];
          if (checkpoint && checkpoint.id !== resolution.proposalId) return result;
          get().handlePlansChanged({
            sessionId: resolution.sessionId,
            state: result.state,
            proposal: result.proposal,
            proposalId: result.proposal.id,
            action: result.action,
            targetPermissionMode: result.targetPermissionMode,
          });
          return result;
        } catch (error) {
          if ((error as { code?: unknown })?.code === PLAN_APPROVAL_TIMEOUT) {
            await get().restorePendingPlan(resolution.sessionId);
          }
          throw error;
        }
      })();
      interactionRuntime.planResolutionRequests.set(
        resolution.proposalId,
        request,
      );
      try {
        return await request;
      } finally {
        if (
          interactionRuntime.planResolutionRequests.get(resolution.proposalId) ===
          request
        ) {
          interactionRuntime.planResolutionRequests.delete(resolution.proposalId);
        }
      }
    },

    showToast: (message, options) => {
      const variant = options?.variant ?? "info";
      const duration =
        options?.duration ??
        (variant === "error" ? TOAST_ERROR_DURATION_MS : TOAST_DURATION_MS);
      set((state) => {
        const kept = state.toasts.filter(
          (item) => item.message !== message || item.variant !== variant ||
            item.sessionId !== options?.sessionId,
        );
        const next = [
          ...kept,
          {
            id: interactionRuntime.nextToastId(),
            message,
            variant,
            duration,
            sound: options?.sound !== false,
            sessionId: options?.sessionId,
          },
        ];
        return { toasts: next.slice(-TOAST_STACK_LIMIT) };
      });
    },
    dismissToast: (id) =>
      set((state) => ({
        toasts: state.toasts.filter((item) => item.id !== id),
      })),
  };
}
