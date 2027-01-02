import i18n from "i18next";
import {
  sidebarViews,
  type AskToolResolution,
  type PlanResolveRequest,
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
import { newPluginViewOpenIntent } from "../../lib/plugin-view-open-request";
import {
  PLUGIN_VIEW_PAGE,
  pruneNavStack,
  resolveStep,
  sameNavEntry,
} from "../../lib/plugin-page-routing";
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
  | "openPluginPage"
  | "dropStalePluginPages"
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
  /** Whether the host currently offers that sidebar plugin page. */
  const isLivePluginPage = (ref: string) =>
    sidebarViews(get().pluginViews).some((view) => view.ref === ref);

  /**
   * Show a route, recording it in history unless `record` is false. A plugin
   * page is one route per view, so its history entry carries the view ref.
   * Callers begin the navigation intent first, so a slower session switch
   * cannot land over the page.
   */
  const showPage = (
    page: AppState["page"],
    pluginViewRef: string | null,
    record: boolean,
    subject: { location?: string | null } = {},
  ) => {
    const ref = page === PLUGIN_VIEW_PAGE ? pluginViewRef : null;
    const location = page === PLUGIN_VIEW_PAGE ? subject.location?.trim() || null : null;
    const pageSubject = {
      pluginPageLocation: location,
      pluginPageOpenIntent: location ? newPluginViewOpenIntent() : null,
    };
    // Settings is a dialog over the page; a page navigation dismisses it,
    // exactly as leaving the former full-window Settings route did.
    set((state) => {
      if (!record) return { page, pluginViewRef: ref, settingsOpen: false, ...pageSubject };
      const entry: AppState["navStack"][number] = {
        page,
        sessionId: page === "chat" ? state.activeSessionId : undefined,
        ...(ref ? { pluginViewRef: ref } : {}),
      };
      const stack = state.navStack.slice(0, state.navIndex + 1);
      const same = sameNavEntry(stack[stack.length - 1], entry);
      const nextStack = same ? stack : [...stack, entry].slice(-50);
      return {
        page,
        pluginViewRef: ref,
        settingsOpen: false,
        navStack: nextStack,
        navIndex: nextStack.length - 1,
        ...pageSubject,
      };
    });
  };

  /** Restore a history entry, skipping plugin pages that went stale. */
  const step = (direction: -1 | 1) => {
    const intent = runtime.beginNavigationIntent();
    const state = get();
    const index = resolveStep(state.navStack, state.navIndex, direction, isLivePluginPage);
    if (index === null) return;
    const entry = state.navStack[index];
    set({
      navIndex: index,
      page: entry.page,
      pluginViewRef: entry.pluginViewRef ?? null,
      pluginPageLocation: null,
      pluginPageOpenIntent: null,
    });
    if (entry.page === "chat" && entry.sessionId) {
      void get().selectSession(entry.sessionId, {
        record: false,
        navigationIntent: intent,
      });
      set({ navIndex: index });
    }
  };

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
      // The plugin page route needs a view; `openPluginPage` names it.
      const ref = page === PLUGIN_VIEW_PAGE ? get().pluginViewRef : null;
      showPage(page, ref, opts?.record !== false);
    },

    openPluginPage: (ref, options) => {
      if (!isLivePluginPage(ref)) return;
      runtime.beginNavigationIntent();
      showPage(PLUGIN_VIEW_PAGE, ref, true, { location: options?.location });
    },

    dropStalePluginPages: (liveRefs) => {
      const state = get();
      const onStalePage = state.page === PLUGIN_VIEW_PAGE &&
        (!state.pluginViewRef || !liveRefs.has(state.pluginViewRef));
      const pruned = pruneNavStack(state.navStack, state.navIndex, (ref) => liveRefs.has(ref), {
        page: "chat",
        sessionId: state.activeSessionId,
      });
      const unchanged = pruned.stack.length === state.navStack.length &&
        pruned.stack.every((entry, index) => entry === state.navStack[index]);
      if (!onStalePage && unchanged) return;
      set({
        navStack: pruned.stack,
        navIndex: pruned.index,
        ...(onStalePage ? { page: "chat" as const, pluginViewRef: null } : {}),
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
    canNavBack: () => {
      const state = get();
      return resolveStep(state.navStack, state.navIndex, -1, isLivePluginPage) !== null;
    },
    canNavForward: () => {
      const state = get();
      return resolveStep(state.navStack, state.navIndex, 1, isLivePluginPage) !== null;
    },

    navBack: () => step(-1),

    navForward: () => step(1),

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
          if (result.ok === false) return result;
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
