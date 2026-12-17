import i18n from "i18next";
import { fileLineLabel, formatFileInsert, RACP_DEFAULT_LIMITS } from "@pi-desktop/shared";
import type {
  AgentQueueChangedEvent,
  AgentPromptAttachment,
  AppError,
  UiMessage,
  QueuedTurnSummary,
} from "@pi-desktop/shared";
import { historyMutationDecision, useModesStore } from "../../features/modes/modes-store";
import { api } from "../../lib/api";
import { pendingRevisionPlan } from "../../lib/plan-mode-state";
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

const QUEUE_LIMIT_PER_SESSION = RACP_DEFAULT_LIMITS.maxQueuedTurnsPerSession;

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
  | "refreshQueuedPrompts"
  | "applyQueueChanged"
  | "sendPrompt"
  | "sendPlanRevision"
  | "steerPrompt"
> {
  const queuedDrafts = new Map<string, ComposerDraftSnapshot>();
  const pendingSubmissions = new Set<string>();
  const queueRefreshes = new Map<string, object>();

  // A live turn defers session.configure until settlement. Queue the choice
  // against the catalog now; Main revalidates it without changing that turn.
  function deferredQueueMode(sessionId: string) {
    if (!get().runningSessions[sessionId]) return undefined;
    const mode = runtime.modeSelectionLock.mode(sessionId);
    return mode && runtime.modeSelectionLock.deferred(sessionId, mode)
      && useModesStore.getState().catalog?.modes.some(entry => entry.id === mode && entry.available)
      ? mode : undefined;
  }

  function modeSendState(sessionId: string) {
    const session = get().sessions.find((row) => row.id === sessionId);
    const { catalog, runs } = useModesStore.getState();
    const openRuns = runs[sessionId] ?? [];
    const queue = get().queuedPrompts?.[sessionId] ?? [];
    const modeId = deferredQueueMode(sessionId) ?? session?.mode;
    const staged = !isRemoteSession(session) && session?.source !== "pi-native" &&
      (catalog?.modes.some((mode) => mode.id === modeId && mode.hasStageTransition === true) ?? false);
    return {
      modeId,
      staged,
      hasParent: openRuns.length > 0,
      stagedLocked: staged && (queue.some((item) => item.queuedStaged === true) ||
        openRuns.some((run) => run.nestedKind === "staged")),
      queueFull: queue.length >= QUEUE_LIMIT_PER_SESSION,
    };
  }

  function warnAdmission(code: unknown): boolean {
    const key = code === "MODE_NESTED_STAGED_LOCKED" ? "chat.modeNestedStagedLocked"
      : code === "MODE_QUEUE_FULL" ? "chat.modeQueueFull" : null;
    if (!key) return false;
    get().showToast(i18n.t(key), { variant: "warning" });
    return true;
  }

  function warnAdmissionError(error: unknown): boolean {
    return typeof error === "object" && error !== null && "code" in error && warnAdmission(error.code);
  }

  function resetAcceptedGoalInput(sessionId: string, selection: number): void {
    if ((runtime.sessionModeSelections.get(sessionId) ?? 0) !== selection) return;
    const current = get().sessions.find((session) => session.id === sessionId);
    if (!current || current.mode !== "goal") return;
    const pending = runtime.pendingSessionConfigurations.get(sessionId);
    runtime.pendingSessionConfigurations.set(sessionId, runtime.mergeSessionConfiguration(pending, { ...current, mode: "agent" }));
    runtime.modeSelectionLock.acknowledge(sessionId);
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
      queuedModeId: entry.queuedModeId,
      queuedStaged: entry.queuedStaged,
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
    enqueuePrompt: async (content, draft, requestedSessionId) => {
      const sessionId = requestedSessionId ?? get().activeSessionId;
      if (!sessionId) return false;
      const modeSelection = deferredQueueMode(sessionId) ? undefined : runtime.modeSelectionLock.pending(sessionId);
      if (modeSelection && (!await modeSelection || (!requestedSessionId && get().activeSessionId !== sessionId))) return false;
      if (isRemoteSession(get().sessions.find((session) => session.id === sessionId)) || sessionId.startsWith("remote:")) return false;
      const mode = modeSendState(sessionId);
      if (mode.stagedLocked && warnAdmission("MODE_NESTED_STAGED_LOCKED")) return false;
      if (mode.queueFull && warnAdmission("MODE_QUEUE_FULL")) return false;
      const startGoal = mode.modeId === "goal";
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
        ...(mode.staged ? { queuedModeId: mode.modeId, queuedStaged: true } : {}),
      };
      set((state) => ({
        queuedPrompts: enqueueQueuedPrompt(state.queuedPrompts, item),
      }));
      const attachments = promptAttachmentsFromDraft(queuedDraft.fileReferences);
      return api
        .queuePrompt({
          sessionId,
          ...(mode.modeId ? { queuedModeId: mode.modeId } : {}),
          content,
          startGoal,
          ...(attachments.length ? { attachments } : {}),
        })
        .then((entry) => {
          queuedDrafts.set(entry.id, queuedDraft);
          set((state) => {
            const queue = state.queuedPrompts[sessionId] ?? [];
            // Keep the reservation across acknowledgement and the next queue
            // snapshot, but do not resurrect an entry no longer queued by Main.
            const mirrored = queue.some((row) => row.id === entry.id);
            const next = mirrored || entry.position === 0
              ? queue.filter((row) => row.id !== item.id).map((row) => row.id === entry.id ? { ...row, draft: queuedDraft } : row)
              : queue.map((row) => row.id === item.id ? toQueuedPrompt(entry) : row);
            return { queuedPrompts: { ...state.queuedPrompts, [sessionId]: next } };
          });
          void get().refreshQueuedPrompts(sessionId);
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
          if (!warnAdmissionError(error)) {
            get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
          }
          return false;
        });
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

    sendQueuedNow: async (promptId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      const queuedMode = queuedPromptForSession(get().queuedPrompts, sessionId, promptId)?.queuedModeId;
      // Only legacy rows without a captured mode follow the Composer picker.
      const selected = queuedMode ? undefined : runtime.modeSelectionLock.pending(sessionId);
      if (selected && (!await selected || get().activeSessionId !== sessionId)) return;
      const state = get();
      const expectedTurnId = state.agentStatuses[sessionId]?.currentTurnId;
      const item = queuedPromptForSession(
        get().queuedPrompts,
        sessionId,
        promptId,
      );
      if (!item || isPendingQueuedPrompt(item) || isPromotedQueuedPrompt(item)) {
        return;
      }
      if (item.queuedStaged === true) {
        get().showToast(i18n.t("chat.sendNowStagedUnavailable"), { variant: "warning" });
        return;
      }
      const composerMode = item.queuedModeId ?? state.sessions.find((session) => session.id === sessionId)?.mode;
      if (!composerMode) {
        set((state) => ({ queuedPrompts: promoteQueuedPrompt(state.queuedPrompts, sessionId, promptId) }));
      }
      try {
        const result = await api.prioritizeQueuedPrompt(promptId, composerMode
          ? { sessionId, expectedTurnId, composerMode } : undefined);
        if (result?.immediate === "waiting") {
          get().showToast(i18n.t("chat.sendNowWorkflowWaiting"), { variant: "warning" });
        } else if (result?.immediate === "started") {
          void get().refreshSessions();
        }
      } catch (error) {
        await get().refreshQueuedPrompts(sessionId);
        if (!warnAdmissionError(error)) {
          get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
        }
      }
    },

    refreshQueuedPrompts: async (sessionId) => {
      const request = {};
      queueRefreshes.set(sessionId, request);
      try {
        const { entries } = await api.listQueuedPrompts(sessionId);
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
      const sessionId = get().activeSessionId;
      if (!sessionId) return false;
      const selected = deferredQueueMode(sessionId) ? undefined : runtime.modeSelectionLock.pending(sessionId);
      if (selected && (!await selected || get().activeSessionId !== sessionId)) return false;
      const state = get();
      const session = state.sessions.find((row) => row.id === sessionId);
      if (!sessionAllows(session, "canSteer")) return false;
      const mode = modeSendState(sessionId);
      if (mode.stagedLocked && warnAdmission("MODE_NESTED_STAGED_LOCKED")) return false;
      if (mode.staged && (mode.hasParent || state.runningSessions[sessionId])) {
        get().showToast(i18n.t("chat.sendNowStagedUnavailable"), { variant: "warning" });
        return false;
      }
      const expectedTurnId = state.agentStatuses[sessionId]?.currentTurnId;
      if (
        !expectedTurnId || !state.runningSessions[sessionId] ||
        state.pendingPlans[sessionId]?.status === "pending"
      ) {
        get().showToast(i18n.t("chat.steeringUnavailable"), { variant: "info" });
        return false;
      }
      if (historyMutationDecision(sessionId)) {
        const queued = await get().enqueuePrompt(content, draft, sessionId);
        if (queued) get().showToast(i18n.t("chat.sendNowWorkflowWaiting"), { variant: "warning" });
        return queued;
      }
      const message = optimisticUserMessage(
        crypto.randomUUID(), content, draft?.fileReferences ?? [],
      );
      message.steering = true;
      runtime.insertOptimisticUserMessage(sessionId, message);
      try {
        const result = await api.steer({
          // Append to the named live turn; never request a mode change or replacement.
          sessionId, expectedTurnId, content, messageId: message.id,
          attachments: draft ? promptAttachmentsFromDraft(draft.fileReferences) : [],
        });
        if (result.queued || !result.accepted) runtime.retractOptimisticUserMessage(sessionId, message);
        if (result.immediate === "waiting") {
          get().showToast(i18n.t("chat.sendNowWorkflowWaiting"), { variant: "warning" });
        }
        return result.accepted;
      } catch (error) {
        runtime.retractOptimisticUserMessage(sessionId, message);
        const failure = messageErrorFromUnknown(error);
        if (warnAdmission(failure.code)) return false;
        get().showToast(
          failure.code === "TURN_NOT_FOUND"
            ? i18n.t("chat.steeringUnavailable")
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
            get().sessions.find((row) => row.id === sessionId)?.mode !== "plan") return false;
        return await get().sendPrompt(content, draft, sessionId);
      } catch (error) {
        get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
        return false;
      } finally {
        pendingSubmissions.delete(key);
      }
    },

    sendPrompt: async (content, draft, requestedSessionId, onAccepted) => {
      let sessionId = requestedSessionId ?? get().activeSessionId;
      const target = get().sessions.find((session) => session.id === sessionId) ?? (sessionId ? { id: sessionId } : undefined);
      if (!sessionAllows(target, "canPrompt")) return false;
      if (draft?.fileReferences.length && !sessionAllows(target, "canAttach")) return false;
      if (isRemoteSession(target) && sessionId && get().runningSessions[sessionId]) return false;
      const submissionKey = sessionId ? `session:${sessionId}` : "draft";
      if (pendingSubmissions.has(submissionKey)) {
        if (sessionId && modeSendState(sessionId).stagedLocked) warnAdmission("MODE_NESTED_STAGED_LOCKED");
        return false;
      }
      pendingSubmissions.add(submissionKey);
      let materializedKey: string | undefined;
      try {
        if (sessionId) {
          const modeSelection = deferredQueueMode(sessionId) ? undefined : runtime.modeSelectionLock.pending(sessionId);
          if (modeSelection && (!await modeSelection || (!requestedSessionId && get().activeSessionId !== sessionId))) return false;
        }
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
        if (get().pendingPlans[sessionId]?.status === "pending") return false;
        const mode = modeSendState(sessionId);
        if (mode.stagedLocked && warnAdmission("MODE_NESTED_STAGED_LOCKED")) return false;
        if (get().runningSessions[sessionId] || (mode.staged && mode.hasParent)) {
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
          const accepted = await get().enqueuePrompt(content, draft, sessionId);
          if (accepted) onAccepted?.(sessionId);
          return accepted;
        }
        const startedIn = sessionId;
        const startGoal = mode.modeId === "goal";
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
        // this same call to the owning `pi-host`, whose `session/deriveTitle`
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
        const releaseUnstarted = () => {
          if (runtime.submittedComposerDrafts.get(startedIn) === submission) {
            runtime.submittedComposerDrafts.delete(startedIn);
            set((state) => {
              const running = state.agentStatuses[startedIn]?.isRunning ?? false;
              return {
                isRunning: state.activeSessionId === startedIn ? running : state.isRunning,
                runningSessions: { ...state.runningSessions, [startedIn]: running },
              };
            });
          }
          runtime.retractOptimisticUserMessage(startedIn, optimisticMessage);
          void flushPendingSessionConfiguration(startedIn);
        };
        try {
          if (get().pendingPlans[sessionId]?.status === "pending") {
            releaseUnstarted();
            return false;
          }
          const submissionRecord = runtime.submittedComposerDrafts.get(startedIn);
          if (submissionRecord?.abortResolution && (await submissionRecord.abortResolution)) {
            runtime.submittedComposerDrafts.delete(startedIn);
            return false;
          }
          const response = await api.prompt({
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
          if (response?.queued) {
            releaseUnstarted();
            queuedDrafts.set(response.turnId, submission.draft);
            void get().refreshQueuedPrompts(startedIn);
            if (startGoal) resetAcceptedGoalInput(startedIn, selection);
            onAccepted?.(startedIn);
            return true;
          }
          // The Host can refuse admission without opening a turn or emitting an end event.
          if (response?.accepted === false) {
            releaseUnstarted();
            return false;
          }
          if (current?.source !== "pi-native" && current?.source !== "remote") {
            get().rememberModel(current ?? {});
          }
          if (startGoal) resetAcceptedGoalInput(startedIn, selection);
          onAccepted?.(startedIn);
          return true;
        } catch (error) {
          if (warnAdmissionError(error)) {
            releaseUnstarted();
            return false;
          }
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
          void flushPendingSessionConfiguration(startedIn);
          return false;
        }
      } catch (error) {
        // Keep sendPrompt's Promise<boolean> contract so the composer can
        // restore a draft cleared before submission, even on unexpected setup errors.
        return false;
      } finally {
        pendingSubmissions.delete(submissionKey);
        if (materializedKey) pendingSubmissions.delete(materializedKey);
      }
    },
  };
}
