import i18n from "i18next";
import { fileLineLabel, formatFileInsert, serializeInlineComposerFileReferences } from "@pi-desktop/shared";
import type {
  AgentQueueChangedEvent,
  AgentPromptAttachment,
  AppError,
  UiMessage,
  QueuedTurnSummary,
} from "@pi-desktop/shared";
import { referenceInputFor } from "../../lib/composer-reference-input";
import { api } from "../../lib/api";
import { isDraftAttachmentPath } from "../../lib/composer-draft-cache";
import { expertsApi } from "../../features/experts/experts-api";
import { useExpertsStore } from "../../features/experts/experts-store";
import { refreshSessionGoal } from "../../features/goals/goals-sync";
import { isSessionInPlanDrafting, pendingRevisionPlan } from "../../lib/plan-mode-state";
import { isRemoteSession, sessionAllows } from "../../lib/remote-session-safety";
import {
  enqueueQueuedPrompt,
  isPendingQueuedPrompt,
  isPromotedQueuedPrompt,
  promoteQueuedPrompt,
  queuedPromptForSession,
  removeQueuedPrompt,
  reorderQueuedPrompt,
  type QueuedPrompt,
} from "../../lib/queued-prompts";
import type {
  ComposerDraftSnapshot,
  ComposerPrefill,
} from "../../lib/composer-smart-stop";
import { optimisticUserMessage } from "../../lib/session-transcript";
import {
  isDefaultSessionTitle,
  promptFallbackSessionTitle,
  untitledTaskTitle,
} from "../../lib/session-title-utils";
import type { AppState } from "../app-state";
import {
  type SessionRuntime,
  type SubmittedComposerDraft,
} from "../runtime/session-runtime";
import type { StoreAccess } from "./types";

type PromptAttachmentConverter = (
  references: ComposerDraftSnapshot["fileReferences"],
) => AgentPromptAttachment[];

export type QueueSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  promptAttachmentsFromDraft: PromptAttachmentConverter;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  viewingSessionIdForPrompt: (
    state: Pick<AppState, "page" | "activeSessionId">,
    sessionId: string,
  ) => string | null;
  messageErrorFromUnknown: (error: unknown) => AppError;
  assistantErrorMessage: (error: AppError) => UiMessage;
  materializeDraftSession: (intent?: number) => Promise<string | null>;
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
};

function errorCodeFromUnknown(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { errorCode?: unknown; code?: unknown };
  if (typeof value.errorCode === "string" && value.errorCode) return value.errorCode;
  if (typeof value.code === "string" && value.code) return value.code;
  return undefined;
}

export function createQueueSlice({
  get,
  set,
  runtime,
  promptAttachmentsFromDraft,
  withoutRecordKey,
  viewingSessionIdForPrompt,
  messageErrorFromUnknown,
  assistantErrorMessage,
  materializeDraftSession,
  flushPendingSessionConfiguration,
}: QueueSliceDependencies): Pick<
  AppState,
  | "enqueuePrompt"
  | "removeQueuedPrompt"
  | "moveQueuedPrompt"
  | "editQueuedPrompt"
  | "sendQueuedNow"
  | "sendFirstQueuedNow"
  | "refreshQueuedPrompts"
  | "applyQueueChanged"
  | "sendPrompt"
  | "sendPlanRevision"
  | "steerPrompt"
> {
  const queuedDrafts = new Map<string, ComposerDraftSnapshot>();
  const pendingSubmissions = new Set<string>();
  const pendingFollowUps = new Map<string, { draft?: ComposerDraftSnapshot; promote: boolean }>();
  const queueRefreshes = new Map<string, object>();

  function canSendImmediately(sessionId: string, draft?: ComposerDraftSnapshot): boolean {
    const state = get();
    const target = state.sessions.find(session => session.id === sessionId);
    if (!target || isRemoteSession(target) || target.source === "pi-native") return false;
    return sessionAllows(target, "canPrompt") && sessionAllows(target, "canSteer") &&
      (!draft?.fileReferences.some(reference => reference.kind !== "task") || sessionAllows(target, "canAttach")) &&
      state.pendingPlans[sessionId]?.status !== "pending" && state.planCheckpoints?.[sessionId]?.status !== "pending" &&
      !useExpertsStore.getState().hasPendingConfirmation(sessionId);
  }

  function resetAcceptedGoalInput(sessionId: string, selection: number): void {
    if ((runtime.sessionModeSelections.get(sessionId) ?? 0) !== selection) return;
    const current = get().sessions.find((session) => session.id === sessionId);
    if (!current || current.mode !== "goal") return;
    const pending = runtime.pendingSessionConfigurations.get(sessionId);
    runtime.pendingSessionConfigurations.set(sessionId, runtime.mergeSessionConfiguration(pending, { ...current, mode: "agent" }));
    set((state) => ({ sessions: state.sessions.map((session) => session.id === sessionId ? { ...session, mode: "agent" } : session) }));
    void flushPendingSessionConfiguration(sessionId).catch((error: unknown) => {
      get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    });
  }

  function toQueuedPrompt(entry: QueuedTurnSummary): QueuedPrompt {
    return {
      id: entry.id,
      sessionId: entry.sessionId,
      content: entry.content,
      draft: queuedDrafts.get(entry.id) ?? {
        text: entry.content,
        fileReferences: (entry.attachments ?? []).map((attachment) => {
          const token = attachment.lineRange
            ? fileLineLabel(attachment.path, attachment.lineRange)
            : formatFileInsert(attachment.path, "file").trim();
          return {
            ...attachment,
            // Keep restored inline files removable with their visible @path.
            ...(attachment.kind === "file" && entry.content.includes(token) ? { token } : {}),
          };
        }),
      },
      createdAt: Date.parse(entry.createdAt) || Date.now(),
      ...(entry.deliveryUncertain ? { deliveryUncertain: true } : {}),
      // The Host owns ordering and priority: entries arrive in delivery order.
      ...(entry.priority === undefined ? {} : { priority: entry.priority }),
    };
  }

  function applyQueueEntries(
    sessionId: string,
    entries: QueuedTurnSummary[],
  ): void {
    set((state) => {
      const current = state.queuedPrompts[sessionId] ?? [];
      const pending = current.filter(isPendingQueuedPrompt);
      const mirrored = entries.map((entry) => toQueuedPrompt(entry));
      for (const item of current) {
        if (
          !isPendingQueuedPrompt(item) &&
          !entries.some((entry) => entry.id === item.id)
        ) {
          queuedDrafts.delete(item.id);
        }
      }
      const next = { ...state.queuedPrompts };
      const merged = [...mirrored, ...pending];
      if (merged.length === 0) delete next[sessionId];
      else next[sessionId] = merged;
      return { queuedPrompts: next };
    });
  }

  /** Only acknowledged rows have a Host id that can actually be removed. */
  function detachQueuedPrompt(sessionId: string, promptId: string): void {
    if (promptId.startsWith("pending:")) return;
    set((state) => ({
      queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId),
    }));
    queuedDrafts.delete(promptId);
    void api.removeQueuedPrompt(promptId).catch((error) => {
      get().showToast(
        error instanceof Error ? error.message : String(error),
        { variant: "error" },
      );
      void get().refreshQueuedPrompts(sessionId);
    });
  }

  return {
    enqueuePrompt: async (content, draft, requestedSessionId, immediateSend) => {
      const sessionId = requestedSessionId ?? get().activeSessionId;
      if (!sessionId) return false;
      const target = get().sessions.find((session) => session.id === sessionId);
      if (isRemoteSession(target) || sessionId.startsWith("remote:")) return false;
      if (immediateSend && !canSendImmediately(sessionId, draft)) return false;
      const startGoal = target?.mode === "goal" ||
        Boolean(draft?.fileReferences.some((reference) => reference.kind === "task" && reference.path === "goal"));
      const selection = runtime.sessionModeSelections.get(sessionId) ?? 0;
      const queuedDraft: ComposerDraftSnapshot = draft
        ? {
            text: draft.text,
            fileReferences: draft.fileReferences.map((reference) => ({
              ...reference,
            })),
          }
        : { text: content, fileReferences: [] };
      const item: QueuedPrompt = {
        id: `pending:${crypto.randomUUID()}`,
        sessionId,
        content,
        draft: queuedDraft,
        createdAt: Date.now(),
      };
      const admission = { draft: queuedDraft, promote: false };
      if (!immediateSend) pendingFollowUps.set(item.id, admission);
      set((state) => ({
        queuedPrompts: enqueueQueuedPrompt(state.queuedPrompts, item),
      }));
      const attachments = promptAttachmentsFromDraft(queuedDraft.fileReferences);
      return api
        .queuePrompt({
          ...referenceInputFor(draft),
          sessionId,
          content,
          startGoal,
          ...(immediateSend ? { immediateSend: true } : {}),
          ...(attachments.length ? { attachments } : {}),
        })
        .then((entry) => {
          // Promoted rows cannot be edited and may already have drained. A
          // degraded promotion stays editable, so keep its original snapshot.
          const waiting = entry.sessionId === sessionId && entry.position !== 0 && !immediateSend;
          if (waiting || entry.promotion === "degraded") queuedDrafts.set(entry.id, queuedDraft);
          set((state) => {
            const queues = removeQueuedPrompt(state.queuedPrompts, sessionId, item.id);
            if (!waiting || queuedPromptForSession(queues, sessionId, entry.id)) return { queuedPrompts: queues };
            return { queuedPrompts: enqueueQueuedPrompt(queues, toQueuedPrompt(entry)) };
          });
          if (waiting && admission.promote && get().activeSessionId === sessionId) {
            void get().sendQueuedNow(entry.id).then(() => get().refreshQueuedPrompts(sessionId));
          } else {
            void get().refreshQueuedPrompts(sessionId);
          }
          if (startGoal) resetAcceptedGoalInput(sessionId, selection);
          return true;
        })
        .catch((error) => {
          set((state) => ({
            queuedPrompts: removeQueuedPrompt(
              state.queuedPrompts,
              sessionId,
              item.id,
            ),
          }));
          get().showToast(
            immediateSend && errorCodeFromUnknown(error) === "EXPERT_CONFIRMATION_PENDING"
              ? i18n.t("errors.EXPERT_CONFIRMATION_PENDING")
              : error instanceof Error ? error.message : String(error),
            { variant: "error" },
          );
          return false;
        })
        .finally(() => pendingFollowUps.delete(item.id));
    },

    removeQueuedPrompt: async (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const item = queuedPromptForSession(get().queuedPrompts, sessionId, promptId);
      if (!item || isPendingQueuedPrompt(item)) return;
      try {
        // The Host arbitrates cancellation against delivery. Keep the row
        // visible until it confirms that this input will not be executed.
        await api.removeQueuedPrompt(promptId);
        set((state) => ({
          queuedPrompts: removeQueuedPrompt(state.queuedPrompts, sessionId, promptId),
        }));
        queuedDrafts.delete(promptId);
      } catch (error) {
        const conflict = error instanceof Error && "code" in error && error.code === "CONFLICT";
        get().showToast(conflict ? i18n.t("chat.queuedPromptAlreadyStarted") :
          error instanceof Error ? error.message : String(error), { variant: "error" });
      } finally {
        await get().refreshQueuedPrompts(sessionId);
      }
    },

    /** Return one waiting row to the composer as an editable draft. */
    editQueuedPrompt: (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item || isPendingQueuedPrompt(item) || isPromotedQueuedPrompt(item)) {
        return;
      }
      // `item.content` is token-stripped; the row's captured draft is the text
      // and the inline file references the user actually wrote.
      const restored: ComposerPrefill = {
        sessionId,
        text: item.draft.text,
        fileReferences: item.draft.fileReferences.map((reference) => ({
          ...reference,
        })),
      };
      detachQueuedPrompt(sessionId, promptId);
      set({ composerPrefill: restored });
    },

    /** Move one waiting row past its neighbour; promoted rows stay locked. */
    moveQueuedPrompt: async (promptId, direction) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item || isPendingQueuedPrompt(item) || isPromotedQueuedPrompt(item)) {
        return;
      }
      const before = get().queuedPrompts;
      const moved = reorderQueuedPrompt(
        before,
        sessionId,
        promptId,
        direction,
      );
      // A promoted neighbour means the row already sits at its block boundary.
      if (moved === before) return;
      set({ queuedPrompts: moved });
      try {
        await api.reorderQueuedPrompt(promptId, direction);
      } catch (error) {
        void get().refreshQueuedPrompts(sessionId);
        get().showToast(
          error instanceof Error ? error.message : String(error),
          { variant: "error" },
        );
      }
    },

    sendFirstQueuedNow: async (sessionId) => {
      const state = get();
      if (state.activeSessionId !== sessionId) return;
      const item = state.queuedPrompts[sessionId]?.find(row =>
        !isPromotedQueuedPrompt(row) && !row.deliveryUncertain &&
        (!isPendingQueuedPrompt(row) || pendingFollowUps.has(row.id)),
      );
      if (item && !isPendingQueuedPrompt(item)) return state.sendQueuedNow(item.id);
      const admission = pendingFollowUps.get(item?.id ?? `session:${sessionId}`);
      if (admission && canSendImmediately(sessionId, admission.draft)) admission.promote = true;
    },

    sendQueuedNow: async (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item || item.deliveryUncertain || isPendingQueuedPrompt(item) || isPromotedQueuedPrompt(item) ||
          !canSendImmediately(sessionId, item.draft)) {
        return;
      }
      const promotion = `promote:${sessionId}:${promptId}`;
      if (pendingSubmissions.has(promotion)) return;
      pendingSubmissions.add(promotion);
      queueRefreshes.delete(sessionId);
      set((state) => ({
        queuedPrompts: promoteQueuedPrompt(
          state.queuedPrompts,
          sessionId,
          promptId,
        ),
      }));
      try {
        // The Host delivers promoted input into the active turn, or keeps it
        // queued when that turn can no longer accept steering.
        await api.prioritizeQueuedPrompt(promptId);
      } catch (error) {
        await get().refreshQueuedPrompts(sessionId);
        const code = errorCodeFromUnknown(error);
        const detail =
          code === "EXPERT_CONFIRMATION_PENDING"
            ? i18n.t("errors.EXPERT_CONFIRMATION_PENDING")
            : error instanceof Error
              ? error.message
              : String(error);
        get().showToast(detail, { variant: "error" });
      } finally {
        pendingSubmissions.delete(promotion);
      }
    },

    refreshQueuedPrompts: async (sessionId) => {
      const activeSession = get();
      const attach = activeSession.page === "chat" && sessionId === activeSession.activeSessionId;
      const request = {};
      queueRefreshes.set(sessionId, request);
      try {
        const { entries } = await api.listQueuedPrompts(sessionId, attach);
        if (queueRefreshes.get(sessionId) !== request) return;
        applyQueueEntries(sessionId, entries);
      } catch {
        // The next queue event resynchronizes the mirror.
      } finally {
        if (queueRefreshes.get(sessionId) === request) queueRefreshes.delete(sessionId);
      }
    },

    applyQueueChanged: (event: AgentQueueChangedEvent) => {
      queueRefreshes.delete(event.sessionId);
      applyQueueEntries(event.sessionId, event.entries);
    },

    steerPrompt: async (content, draft) => {
      const state = get();
      const sessionId = state.activeSessionId;
      if (!sessionId || !canSendImmediately(sessionId, draft)) {
        if (sessionId && useExpertsStore.getState().hasPendingConfirmation(sessionId)) {
          get().showToast(i18n.t("errors.EXPERT_CONFIRMATION_PENDING"), { variant: "info" });
        }
        return false;
      }
      const status = state.agentStatuses[sessionId];
      const expectedTurnId = status?.currentTurnId;
      if (!expectedTurnId || !state.runningSessions[sessionId] || status.activity?.phase === "compacting") {
        // agent_end leaves the request running while a report is pending,
        // without a foreground turn. Unrelated daemons do not count.
        // Admission must be atomic; never follow a rejected direct steer with a push.
        if (state.runningSessions[sessionId]) {
          return get().sendPrompt(content, draft, sessionId, undefined, true);
        }
        get().showToast(i18n.t("chat.steeringUnavailable"), { variant: "info" });
        return false;
      }
      const message = optimisticUserMessage(
        crypto.randomUUID(), content, draft?.fileReferences ?? [],
      );
      message.steering = true;
      runtime.insertOptimisticUserMessage(sessionId, message);
      try {
        const receipt = await api.steer({
          ...referenceInputFor(sessionId.startsWith("remote:") ? undefined : draft),
          sessionId, expectedTurnId, content, messageId: message.id,
          attachments: draft ? promptAttachmentsFromDraft(draft.fileReferences) : [],
        });
        if (!receipt.accepted || receipt.turnId !== expectedTurnId) {
          runtime.retractOptimisticUserMessage(sessionId, message);
          get().showToast(i18n.t("chat.steeringUnavailable"), { variant: "info" });
          return false;
        }
        if (receipt.messageId && receipt.messageId !== message.id) runtime.retractOptimisticUserMessage(sessionId, message);
        return true;
      } catch (error) {
        const current = get();
        if (current.activeSessionId === sessionId && current.messages?.some(row =>
          row !== message && row.id === message.id && row.turnId === expectedTurnId && row.steering && row.role === "user",
        )) return true;
        runtime.retractOptimisticUserMessage(sessionId, message);
        const failure = messageErrorFromUnknown(error);
        const code = errorCodeFromUnknown(error) ?? failure.code;
        get().showToast(
          code === "TURN_NOT_FOUND"
            ? i18n.t("chat.steeringUnavailable")
            : code === "EXPERT_CONFIRMATION_PENDING"
              ? i18n.t("errors.EXPERT_CONFIRMATION_PENDING")
              : failure.code === "SKILL_SOURCE_CHANGED"
                ? i18n.t("chat.steeringSkillChanged")
              : failure.message,
          { variant: "error" },
        );
        return false;
      }
    },

    sendPlanRevision: async (proposal, content, draft) => {
      const { id, sessionId, turnId, toolCallId, version } = proposal;
      const session = get().sessions.find((row) => row.id === sessionId);
      const key = `revision:${id}`;
      const current = pendingRevisionPlan(session, get().planCheckpoints[sessionId], get().pendingPlans[sessionId]);
      if (current?.id !== id || !content.trim()) return false;
      if (draft?.fileReferences.length && !sessionAllows(session, "canAttach")) return false;
      if (get().runningSessions[sessionId] || pendingSubmissions.has(key)) return false;
      pendingSubmissions.add(key);
      try {
        const result = await get().resolvePlan({ proposalId: id, sessionId, turnId, toolCallId, version, action: "reject" });
        // A concurrent approval can win the shared resolution request.
        if (result.proposal.status !== "rejected" || result.state !== "planning") return false;
        if (get().runningSessions[sessionId] || get().planCheckpoints[sessionId]?.id !== id ||
            !isSessionInPlanDrafting(get().sessions.find((row) => row.id === sessionId))) return false;
        return await get().sendPrompt(content, draft, sessionId);
      } catch (error) {
        get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
        return false;
      } finally {
        pendingSubmissions.delete(key);
      }
    },

    sendPrompt: async (content, draft, requestedSessionId, onAccepted, immediateSend) => {
      let sessionId = requestedSessionId ?? get().activeSessionId;
      const target = get().sessions.find((session) => session.id === sessionId) ?? (sessionId ? { id: sessionId } : undefined);
      const leadingTask = draft?.fileReferences.find((reference) => reference.kind === "task")?.path;
      const nonTaskReferences = draft?.fileReferences.filter((reference) => reference.kind !== "task") ?? [];
      if (!sessionAllows(target, "canPrompt")) return false;
      if (nonTaskReferences.length && !sessionAllows(target, "canAttach")) return false;
      if (isRemoteSession(target) && sessionId && get().runningSessions[sessionId]) return false;
      const submissionKey = sessionId ? `session:${sessionId}` : "draft";
      if (pendingSubmissions.has(submissionKey)) return false;
      pendingSubmissions.add(submissionKey);
      const preparing = { draft, promote: false };
      if (!immediateSend && sessionId && get().runningSessions[sessionId]) pendingFollowUps.set(submissionKey, preparing);
      let materializedKey: string | undefined;
      try {
        if (sessionId && get().pendingPlans[sessionId]?.status === "pending") {
          return false;
        }
        if (!sessionId) {
          const createdId = await materializeDraftSession();
          if (!createdId) return false;
          sessionId = createdId;
          const key = `session:${createdId}`;
          if (pendingSubmissions.has(key)) return false;
          pendingSubmissions.add(key);
          materializedKey = key;
        }
        if (!sessionId) throw new Error(i18n.t("errors.noActiveSession"));
        const contextSave = get().pendingModelContextSave?.(sessionId);
        if (contextSave && !await contextSave) return false;
        if (get().pendingPlans[sessionId]?.status === "pending") return false;
        const staged = [...new Set(nonTaskReferences.filter(item => !item.plugin && isDraftAttachmentPath(item.path)).map(item => item.path))];
        if (draft && staged.length) {
          const { files } = await api.adoptDraftFiles(sessionId, staged);
          const saved = new Map(staged.map((path, index) => [path, files[index]]));
          draft.fileReferences = draft.fileReferences.map(item => !item.plugin && saved.has(item.path) ? { ...item, ...saved.get(item.path) } : item);
          content = serializeInlineComposerFileReferences(draft.text, draft.fileReferences);
          if (get().activeSessionId !== sessionId || get().pendingPlans[sessionId]?.status === "pending") return false;
        }
        if (leadingTask && get().runningSessions[sessionId]) {
          get().showToast(i18n.t("experts.taskSlotBusyHint"), { variant: "info" });
          return false;
        }
        if (leadingTask === "plan") {
          try {
            await expertsApi.enterPlan(sessionId);
            void get().refreshSessions().catch(() => undefined);
          } catch (error) {
            const errorCode = errorCodeFromUnknown(error);
            const detail =
              errorCode === "TASK_SLOT_OCCUPIED"
                ? i18n.t("errors.TASK_SLOT_OCCUPIED")
                : error instanceof Error
                  ? error.message
                  : String(error);
            get().showToast(detail, { variant: "error" });
            return false;
          }
        }
        if (get().runningSessions[sessionId]) {
          // Native Pi children have no Desktop prompt queue. Reject the send
          // here so the caller restores the draft instead of round-tripping a
          // queue item the backend refuses.
          if (
            get().sessions.find((session) => session.id === sessionId)?.source ===
            "pi-native"
          ) {
            get().showToast(i18n.t("chat.nativeSessionBusy"), { variant: "info" });
            return false;
          }
          pendingFollowUps.delete(submissionKey);
          if (preparing.promote && get().activeSessionId === sessionId && canSendImmediately(sessionId, draft)) immediateSend = true;
          const accepted = await get().enqueuePrompt(content, draft, sessionId, immediateSend === true);
          if (accepted) onAccepted?.(sessionId);
          return accepted;
        }
        if (immediateSend === true && get().queuedPrompts[sessionId]?.length) {
          // An idle Alt+Enter draft promotes ahead of waiting rows only after
          // normal send validation and slash dispatch. An empty queue starts
          // immediately without the server-side promotion path.
          const accepted = await get().enqueuePrompt(content, draft, sessionId, true);
          if (accepted) onAccepted?.(sessionId);
          return accepted;
        }
        const startedIn = sessionId;
        useExpertsStore.getState().clearInterruptedForSession(startedIn);
        const startGoal =
          leadingTask === "goal" ||
          get().sessions.find((session) => session.id === sessionId)?.mode === "goal";
        const selection = runtime.sessionModeSelections.get(sessionId) ?? 0;
        const messageCountBeforeSend =
          startedIn === get().activeSessionId
            ? get().messages.length
            : runtime.sessionTranscriptCache.get(startedIn)?.length ?? 0;
        const submission: SubmittedComposerDraft = {
          messageCountBeforeSend,
          draft: draft
            ? {
                text: draft.text,
                fileReferences: draft.fileReferences.map((reference) => ({
                  ...reference,
                })),
              }
            : { text: content, fileReferences: [] },
        };
        runtime.submittedComposerDrafts.set(startedIn, submission);
        set((state) => ({
          isRunning: state.activeSessionId === startedIn ? true : state.isRunning,
          error: null,
          errorCode: null,
          errorRetriable: null,
          runningSessions: { ...state.runningSessions, [startedIn]: true },
          latestTurnResults: withoutRecordKey(state.latestTurnResults, startedIn),
          sessionOutcomes: withoutRecordKey(state.sessionOutcomes, startedIn),
        }));
        const optimisticMessage = optimisticUserMessage(
          crypto.randomUUID(),
          content,
          submission.draft.fileReferences,
        );
        runtime.insertOptimisticUserMessage(startedIn, optimisticMessage);
        const current = get().sessions.find((session) => session.id === sessionId);
        // Keeps the session readable without any plugin: the owning host derives
        // a short title from this prompt but leaves it replaceable, so an
        // installed title plugin can still upgrade it after the first turn. A
        // remote session derives on its own host: the backend router forwards
        // this same call to the owning `aiuo-host`, whose `session/deriveTitle`
        // refuses the write once the session was renamed, so a remote session
        // must not be excluded here. A native Pi session owns its title outside
        // this host, so it keeps whatever that surface shows.
        if (
          isDefaultSessionTitle(current?.title) &&
          current?.source !== "pi-native"
        ) {
          const nextTitle = promptFallbackSessionTitle(content, untitledTaskTitle());
          if (!isDefaultSessionTitle(nextTitle)) {
            api
              .deriveSessionTitle(sessionId, nextTitle)
              .then(() => get().refreshSessions())
              .catch(() => {
                // Non-fatal title fallback.
              });
          }
        }
        try {
          if (get().pendingPlans[sessionId]?.status === "pending") {
            runtime.submittedComposerDrafts.delete(startedIn);
            runtime.retractOptimisticUserMessage(startedIn, optimisticMessage);
            set((state) => ({
              isRunning:
                state.activeSessionId === startedIn ? false : state.isRunning,
              runningSessions: { ...state.runningSessions, [startedIn]: false },
            }));
            return false;
          }
          const submissionRecord = runtime.submittedComposerDrafts.get(startedIn);
          if (submissionRecord?.abortResolution && (await submissionRecord.abortResolution)) {
            runtime.submittedComposerDrafts.delete(startedIn);
            return false;
          }
          await api.prompt({
            ...referenceInputFor(isRemoteSession(current) ? undefined : draft),
            sessionId,
            content,
            startGoal,
            messageId: optimisticMessage.id,
            viewingSessionId: isRemoteSession(current) ? null : viewingSessionIdForPrompt(get(), sessionId),
            attachments: draft ? promptAttachmentsFromDraft(draft.fileReferences) : [],
          });
          const submitted = runtime.submittedComposerDrafts.get(startedIn);
          if (submitted?.abortResolution && (await submitted.abortResolution)) {
            return false;
          }
          if (current?.source !== "pi-native" && current?.source !== "remote") {
            get().rememberModel(current ?? {});
          }
          if (startGoal) {
            resetAcceptedGoalInput(startedIn, selection);
            void refreshSessionGoal(startedIn).catch(() => undefined);
            void get().refreshSessions().catch(() => undefined);
          }
          onAccepted?.(startedIn);
          return true;
        } catch (error) {
          runtime.submittedComposerDrafts.delete(startedIn);
          runtime.retractOptimisticUserMessage(startedIn, optimisticMessage);
          const messageError = messageErrorFromUnknown(error);
          const errorRow = assistantErrorMessage(messageError);
          set((state) => {
            return {
              isRunning:
                state.activeSessionId === startedIn ? false : state.isRunning,
              runningSessions: { ...state.runningSessions, [startedIn]: false },
              latestTurnResults: {
                ...state.latestTurnResults,
                [startedIn]: {
                  status: "failed",
                  turnId: `${startedIn}:${Date.now()}`,
                  finishedAt: Date.now(),
                  errorCode: messageError.code,
                },
              },
              sessionOutcomes: { ...state.sessionOutcomes, [startedIn]: "failed" },
              ...(state.activeSessionId === startedIn
                ? { messages: [...state.messages, errorRow] }
                : {}),
            };
          });
          return false;
        }
      } catch (error) {
        // Surface setup/materialization errors (e.g. EXPERT_UNSUPPORTED_SURFACE)
        // while keeping sendPrompt's Promise<boolean> contract so the composer
        // restores a draft cleared before submission.
        const code = errorCodeFromUnknown(error);
        const detail =
          code === "EXPERT_UNSUPPORTED_SURFACE"
            ? i18n.t("errors.EXPERT_UNSUPPORTED_SURFACE")
            : code === "TASK_SLOT_OCCUPIED"
              ? i18n.t("errors.TASK_SLOT_OCCUPIED")
              : code === "EXPERT_UNAVAILABLE"
                ? i18n.t("errors.EXPERT_UNAVAILABLE")
                : error instanceof Error
                  ? error.message
                  : String(error);
        get().showToast(detail, { variant: "error" });
        return false;
      } finally {
        pendingFollowUps.delete(submissionKey);
        pendingSubmissions.delete(submissionKey);
        if (materializedKey) pendingSubmissions.delete(materializedKey);
      }
    },
  };
}
