import type { SessionDetail } from "@pi-desktop/shared";
import type { SessionHistoryReadOptions } from "../../lib/api";
import { isRemoteSession } from "../../lib/remote-session-safety";
import {
  EMPTY_TRANSCRIPT,
  extendTranscriptView,
  TRANSCRIPT_CONTENT_LIMIT,
  TRANSCRIPT_PAGE_SIZE,
  TRANSCRIPT_SEARCH_PAGE_SIZE,
  transcriptViewFromSession,
  transcriptWasRewritten,
  type TranscriptSearchTarget,
  type TranscriptView,
} from "../../lib/transcript-reading";
import type { AppState } from "../app-state";
import type { StoreAccess } from "../slices/types";

type ReadSession = (
  id: string,
  options: SessionHistoryReadOptions,
) => Promise<{ session: SessionDetail | null }>;
type ReadingActions = Pick<
  AppState,
  | "navigateTranscript"
  | "loadTranscriptPage"
  | "returnToLatestTranscript"
  | "prepareReturnToLatestTranscript"
  | "restoreTranscriptReading"
>;

/** Read workflows publish renderer views and never write the runtime/model cache. */
export function createTranscriptReadingRuntime({ get, set }: StoreAccess, read: ReadSession) {
  let nextRequestId = 0;

  function currentView(sessionId: string): TranscriptView {
    const state = get();
    return (
      state.transcriptViews[sessionId] ?? {
        messages:
          state.activeSessionId === sessionId
            ? state.messages
            : (state.retainedTranscripts[sessionId] ?? EMPTY_TRANSCRIPT),
        messageStart: state.sessionHistory[sessionId]?.messageStart ?? 0,
        hasMoreBefore: state.sessionHistory[sessionId]?.hasMoreBefore === true,
        hasMoreAfter: false,
        focus: null,
        loading: null,
      }
    );
  }

  function publish(sessionId: string, view: TranscriptView) {
    set((state) => ({ transcriptViews: { ...state.transcriptViews, [sessionId]: view } }));
  }

  function clearTranscriptView(sessionId: string) {
    set((state) => {
      if (!state.transcriptViews[sessionId]) return {};
      const { [sessionId]: _released, ...transcriptViews } = state.transcriptViews;
      return { transcriptViews };
    });
  }

  function returnToLatestTranscript(sessionId: string) {
    const state = get();
    const view = state.transcriptViews[sessionId];
    if (!view) return;
    const live = state.activeSessionId === sessionId
      ? state.messages : (state.retainedTranscripts[sessionId] ?? EMPTY_TRANSCRIPT);
    // Keep pages that extend the live tail, without joining across an unread
    // search/bookmark gap or copying historical data into the model cache.
    if (!view.hasMoreAfter && view.messages.findIndex(row => row.id === live[0]?.id) > 0) {
      publish(sessionId, { ...view, focus: null, restored: false, loading: null });
    } else clearTranscriptView(sessionId);
  }

  function prepareReturnToLatestTranscript(sessionId: string): () => void {
    const current = get().transcriptViews[sessionId];
    if (!current) return () => {};
    const prepared: TranscriptView = { ...current, loading: null };
    publish(sessionId, prepared);
    return () => {
      if (get().transcriptViews[sessionId] === prepared) returnToLatestTranscript(sessionId);
    };
  }

  function reportError(sessionId: string, pending: TranscriptView, error: unknown) {
    if (get().transcriptViews[sessionId] !== pending) return;
    publish(sessionId, { ...pending, loading: null });
    if (get().activeSessionId === sessionId)
      get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
  }

  const actions: ReadingActions = {
    returnToLatestTranscript,
    prepareReturnToLatestTranscript,
    restoreTranscriptReading: async (sessionId, position, signal) => {
      if (signal.aborted || get().activeSessionId !== sessionId || !position.messageId) return false;
      const previous = get().transcriptViews[sessionId];
      const range = currentView(sessionId);
      // A user navigation already in flight always wins over automatic restore.
      if (range.focus || range.loading) return false;
      if (range.messages.some((message) => message.id === position.messageId)) {
        // The page already holds the bookmark, so a bounded read around it would
        // only narrow the transcript. Re-selecting a retained session commits
        // that page while `selectingSessionId` is still set and then swaps
        // `messages` for the revalidated window, so publish the page as the
        // reading range: that keeps the bookmarked row, and the reader's
        // offset, across the swap. Skipping the read also matters because a
        // window around a bookmark in a tail page reports `hasMoreAfter`, which
        // paints the load-later affordance on a conversation nobody left.
        if (get().selectingSessionId === sessionId && !previous?.restored)
          publish(sessionId, { ...range, restored: true });
        return true;
      }
      const pending: TranscriptView = { ...range, restored: true, loading: "target" };
      const rollback = () => {
        if (get().transcriptViews[sessionId] !== pending) return;
        if (previous) publish(sessionId, previous);
        else returnToLatestTranscript(sessionId);
      };
      publish(sessionId, pending);
      signal.addEventListener("abort", rollback, { once: true });
      try {
        const { session } = await read(sessionId, {
          messageAround: position.messageId,
          messageLimit: TRANSCRIPT_SEARCH_PAGE_SIZE,
          contentLimit: TRANSCRIPT_CONTENT_LIMIT,
        });
        if (signal.aborted || get().transcriptViews[sessionId] !== pending) return false;
        if (get().activeSessionId !== sessionId) {
          rollback();
          return false;
        }
        const message = session?.messages.find((row) => row.id === position.messageId);
        if (!session || !message || (message.parentToolCallId && !session.navigationParent)) {
          rollback();
          return false;
        }
        publish(sessionId, { ...transcriptViewFromSession(session), restored: true });
        return true;
      } catch (error) {
        if (!signal.aborted && get().transcriptViews[sessionId] === pending) {
          rollback();
          if (get().activeSessionId === sessionId)
            get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
        }
        return false;
      } finally {
        signal.removeEventListener("abort", rollback);
      }
    },
    navigateTranscript: async (input, onMissing) => {
      const { sessionId } = input;
      if (get().activeSessionId !== sessionId) return;
      const focus: TranscriptSearchTarget = { ...input, requestId: ++nextRequestId };
      const previous: TranscriptView = { ...currentView(sessionId), loading: null };
      if (focus.outline && (previous.focus || previous.restored || previous.messages.length <= TRANSCRIPT_SEARCH_PAGE_SIZE) &&
          previous.messages.some(message => message.id === focus.messageId)) {
        publish(sessionId, { ...previous, focus, restored: true });
        return;
      }
      const pending: TranscriptView = { ...previous, loading: "target" };
      publish(sessionId, pending);
      try {
        const { session } = await read(sessionId, {
          messageAround: focus.messageId,
          messageLimit: TRANSCRIPT_SEARCH_PAGE_SIZE,
          contentLimit: TRANSCRIPT_CONTENT_LIMIT,
        });
        if (get().transcriptViews[sessionId] !== pending) return;
        if (get().activeSessionId !== sessionId) {
          returnToLatestTranscript(sessionId);
          return;
        }
        const message = session?.messages.find((candidate) => candidate.id === focus.messageId);
        if (!session || !message) {
          onMissing?.();
          throw new Error("Message no longer exists in this conversation.");
        }
        if (message.parentToolCallId && !session.navigationParent)
          throw new Error("The task for this message no longer exists in this conversation.");
        set((state) => ({
          transcriptViews: {
            ...state.transcriptViews,
            [sessionId]: { ...transcriptViewFromSession(session, focus), ...(focus.outline ? { restored: true } : {}) },
          },
        }));
      } catch (error) {
        if (get().transcriptViews[sessionId] !== pending) return;
        publish(sessionId, previous);
        if (get().activeSessionId === sessionId)
          get().showToast(error instanceof Error ? error.message : String(error), {
            variant: "error",
          });
      }
    },
    loadTranscriptPage: async (sessionId, direction) => {
      const view = currentView(sessionId);
      const remote = isRemoteSession({ id: sessionId });
      if (remote && direction === "after" && view.messageEnd === undefined) return;
      if (view.loading || !(direction === "before" ? view.hasMoreBefore : view.hasMoreAfter))
        return;
      const limit = view.focus ? TRANSCRIPT_SEARCH_PAGE_SIZE : TRANSCRIPT_PAGE_SIZE;
      const pending: TranscriptView = { ...view, loading: direction };
      publish(sessionId, pending);
      try {
        const { session } = await read(sessionId, {
          messageBefore:
            direction === "before" ? view.messageStart : remote ? view.messageEnd : (view.messageEnd ?? 0) + limit,
          messageLimit: limit,
          contentLimit: TRANSCRIPT_CONTENT_LIMIT,
        });
        if (get().transcriptViews[sessionId] !== pending) return;
        if (!session) throw new Error("Conversation no longer exists.");
        const extended = extendTranscriptView(pending, session, direction);
        // Remote numeric values represent opaque Host item cursors. Preserve
        // the returned cursor rather than depending on its ordering. Local
        // transcripts continue merging physical message offsets unchanged.
        publish(sessionId, remote ? {
          ...extended,
          messageStart: direction === "before" ? session.messageStart ?? 0 : view.messageStart,
          messageEnd: direction === "after" ? session.messageEnd : view.messageEnd,
          hasMoreAfter: direction === "after" ? session.hasMoreAfter === true : view.hasMoreAfter,
        } : extended);
      } catch (error) {
        reportError(sessionId, pending, error);
      }
    },
  };

  /** One lifecycle boundary for pane eviction, new turns, and authoritative edits. */
  function reconcile(state: AppState, previous: AppState) {
    for (const [id, view] of Object.entries(state.transcriptViews)) {
      const evicted = !state.retainedSessionIds.includes(id);
      const started =
        (view.focus || view.restored || view.loading === "target") &&
        state.runningSessions[id] &&
        !previous.runningSessions[id];
      const rewritten =
        state.activeSessionId === id &&
        previous.activeSessionId === id &&
        !state.runningSessions[id] &&
        !previous.runningSessions[id] &&
        !(view.restored && previous.selectingSessionId === id) &&
        state.messages !== previous.messages &&
        transcriptWasRewritten(previous.messages, state.messages);
      if (evicted || rewritten) clearTranscriptView(id);
      else if (started) returnToLatestTranscript(id);
    }
  }

  return { actions, reconcile };
}
