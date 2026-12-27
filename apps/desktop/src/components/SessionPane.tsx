import { memo, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { ChatTranscript } from "./ChatTranscript";
import { useChatFind } from "./ChatFind";
import { useAppStore } from "../stores/app-store";
import { headPermission, sessionPermissions } from "../lib/pending-permissions";
import { headAsk } from "../lib/pending-asks";
import { useTranscriptView } from "../hooks/use-transcript-view";
import { useConversationOutline } from "../hooks/use-conversation-outline";
import { TranscriptDisclosureProvider } from "../features/chat/transcript/disclosure";
import type { RestoreTranscriptReading } from "../hooks/use-transcript-reading-position";
import { registerContextPane } from "../features/chat/context/context-pane";

/**
 * One retained conversation pane (ADR 0137).
 *
 * The chat surface mounts one of these per retained session and keys it on the
 * session id, so a pane's transcript DOM, scroll offset, and mounted-row window
 * belong to that session for the pane's whole lifetime. Switching sessions then
 * reveals an already-painted pane instead of re-pointing one shared transcript
 * at different data, which is what made the chat area flash.
 *
 * A pane reads the live `messages` projection while it owns the store-active
 * session, and its retained snapshot once another session takes over. That way
 * leaving a session never blanks the pane the user can come back to.
 */
export const SessionPane = memo(function SessionPane({
  sessionId,
  visible,
}: {
  sessionId: string;
  visible: boolean;
}) {
  const pane = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (visible && pane.current) return registerContextPane(sessionId, pane.current);
  }, [sessionId, visible]);
  const transcript = useTranscriptView(sessionId);
  const loadTranscriptPage = useAppStore((state) => state.loadTranscriptPage);
  const find = useChatFind(pane, visible, sessionId, transcript, loadTranscriptPage);
  const returnToLatest = useAppStore((state) => state.returnToLatestTranscript);
  const prepareReturnToLatest = useAppStore((state) => state.prepareReturnToLatestTranscript);
  const prepareLatest = useCallback(() => prepareReturnToLatest(sessionId), [prepareReturnToLatest, sessionId]);
  const restoreTranscriptReading = useAppStore((state) => state.restoreTranscriptReading);
  const restoreReading = useCallback<RestoreTranscriptReading>(
    (position, signal) => restoreTranscriptReading(sessionId, position, signal),
    [restoreTranscriptReading, sessionId],
  );
  const isRunning = useAppStore(
    (state) => state.runningSessions[sessionId] ?? false,
  );
  const outline = useConversationOutline(sessionId, visible, isRunning, transcript.messages);
  const pendingPermission = useAppStore((state) =>
    headPermission(state.pendingPermissions, sessionId),
  );
  const queuedPermissions = useAppStore((state) =>
    Math.max(0, sessionPermissions(state.pendingPermissions, sessionId).length - 1),
  );
  const askPending = useAppStore((state) =>
    Boolean(headAsk(state.pendingAsks, sessionId)),
  );
  const planningState = useAppStore((state) => state.planningStates[sessionId]);
  const searchTarget = useMemo(
    () =>
      transcript.focus && transcript.parentMessage
        ? {
            ...transcript.focus,
            messageId: transcript.parentMessage.id,
            query: "",
          }
        : transcript.focus,
    [transcript.focus, transcript.parentMessage],
  );

  return (
    <div
      ref={pane}
      className="session-pane"
      data-session-pane={sessionId}
      data-visible={visible ? "true" : "false"}
      // Hidden panes keep their layout box (and therefore their scroll offset);
      // they are removed from the accessibility tree and from hit testing so
      // only the visible conversation can be read or operated.
      aria-hidden={visible ? undefined : true}
      inert={visible ? undefined : true}
    >
      {find?.bar}
      <TranscriptDisclosureProvider sessionId={sessionId}>
        <ChatTranscript
          sessionId={sessionId}
          messages={transcript.messages}
          outlineMessages={outline.messages}
          onOutlineMissing={outline.refresh}
          onDismissFind={find?.close}
          hasMoreBefore={transcript.hasMoreBefore}
          onLoadOlder={() => loadTranscriptPage(sessionId, "before")}
          searchTarget={find ? find.target : searchTarget}
          readingWindow={transcript.historical}
          liveTail={transcript.liveTail}
          onRestoreReading={restoreReading}
          hasMoreAfter={transcript.hasMoreAfter}
          onLoadNewer={() => loadTranscriptPage(sessionId, "after")}
          onReturnToLatest={() => returnToLatest(sessionId)}
          onPrepareReturnToLatest={prepareLatest}
          navigationLoading={transcript.loading}
          isRunning={isRunning}
          pendingPermission={transcript.liveTail ? pendingPermission : undefined}
          queuedPermissions={queuedPermissions}
          askPending={transcript.liveTail ? askPending : false}
          planningState={transcript.liveTail ? planningState : undefined}
          paneVisible={visible}
        />
      </TranscriptDisclosureProvider>
    </div>
  );
});
