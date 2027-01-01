import type { SessionDetail, UiMessage } from "@pi-desktop/shared";
import type { SessionHistoryReadOptions } from "../../lib/api";
import {
  continuationSource,
  requestPrompt,
} from "../../lib/continuation-source";
import {
  TRANSCRIPT_CONTENT_LIMIT,
  TRANSCRIPT_PAGE_SIZE,
} from "../../lib/transcript-reading";
import type { SessionHistoryWindow } from "../app-state";
import type { StoreAccess } from "../slices/types";

export type ReadActionSession = (
  id: string,
  options?: SessionHistoryReadOptions,
) => Promise<{ session: SessionDetail | null }>;

export type ResolvedUserCutWindow = {
  sessionId: string;
  target: UiMessage;
  kept: UiMessage[];
  window?: SessionHistoryWindow;
};

function reportActionReadError(
  get: StoreAccess["get"],
  sessionId: string,
  error: unknown,
  signal?: AbortSignal,
): null {
  if (!signal?.aborted && get().activeSessionId === sessionId) {
    get().showToast(error instanceof Error ? error.message : String(error), {
      variant: "error",
    });
  }
  return null;
}

function actionSnapshotStale(
  get: StoreAccess["get"],
  sessionId: string,
  initialMessages: UiMessage[],
  signal?: AbortSignal,
): boolean {
  const current = get();
  return Boolean(
    signal?.aborted ||
      current.activeSessionId !== sessionId ||
      current.isRunning ||
      current.selectingSessionId ||
      current.messages !== initialMessages,
  );
}

/**
 * Hydrate the complete, uncapped text of one editable user message without
 * loading or mounting the rest of a paged transcript.
 */
export async function readEditableUserMessage(
  { get }: Pick<StoreAccess, "get">,
  read: ReadActionSession,
  messageId: string,
  signal?: AbortSignal,
): Promise<UiMessage | null> {
  const state = get();
  const id = state.activeSessionId;
  if (signal?.aborted || !id || state.isRunning) return null;
  const history = state.sessionHistory[id];
  if (!history?.hasMoreBefore && !history?.contentLimited) {
    const existing = state.messages.find((candidate) => candidate.id === messageId);
    if (existing) {
      return existing.role === "user" && !existing.sessionMessage ? existing : null;
    }
  }
  let detail: { session: SessionDetail | null };
  try {
    detail = await read(id, { messageAround: messageId, messageLimit: 1 });
  } catch (error) {
    return reportActionReadError(get, id, error, signal);
  }
  if (actionSnapshotStale(get, id, state.messages, signal)) return null;
  const message = detail.session?.messages?.find(
    (candidate) => candidate.id === messageId,
  );
  return message?.role === "user" && !message.sessionMessage ? message : null;
}

/**
 * Resolve the bounded prefix kept ahead of an edited user message.
 *
 * Edits inside the active tail window slice in place and preserve its paging
 * cursor; edits targeting an older reading page (or index 0 of a paged tail)
 * read one bounded display window centered on the cut point.
 */
export async function resolveUserCutWindow(
  { get }: Pick<StoreAccess, "get">,
  read: ReadActionSession,
  messageId: string,
): Promise<ResolvedUserCutWindow | null> {
  const state = get();
  const sessionId = state.activeSessionId;
  if (!sessionId || state.isRunning) return null;
  const history = state.sessionHistory[sessionId];
  const userIndex = state.messages.findIndex(
    (candidate) => candidate.id === messageId,
  );
  if (userIndex > 0 || (userIndex === 0 && !history?.hasMoreBefore)) {
    const target = state.messages[userIndex];
    if (target.role !== "user" || target.sessionMessage) return null;
    return {
      sessionId,
      target,
      kept: state.messages.slice(0, userIndex),
      window: history,
    };
  }
  let detail: { session: SessionDetail | null };
  try {
    detail = await read(sessionId, {
      messageAround: messageId,
      messageLimit: TRANSCRIPT_PAGE_SIZE,
      contentLimit: TRANSCRIPT_CONTENT_LIMIT,
    });
  } catch (error) {
    return reportActionReadError(get, sessionId, error);
  }
  if (!detail.session || actionSnapshotStale(get, sessionId, state.messages)) {
    return null;
  }
  const windowMessages = detail.session.messages ?? [];
  const cutIndex = windowMessages.findIndex(
    (candidate) => candidate.id === messageId,
  );
  if (cutIndex < 0) return null;
  const target = windowMessages[cutIndex];
  if (target.role !== "user" || target.sessionMessage) return null;
  return {
    sessionId,
    target,
    kept: windowMessages.slice(0, cutIndex),
    window: {
      messageStart: detail.session.messageStart ?? 0,
      hasMoreBefore: detail.session.hasMoreBefore === true,
      contentLimited: true,
    },
  };
}

function hitUnlinkedCompletionBarrier(
  messages: UiMessage[],
  answerIndex: number,
): boolean {
  let target = messages[answerIndex]?.turnId;
  for (let index = answerIndex - 1; index >= 0; index -= 1) {
    const row = messages[index];
    if (row.parentToolCallId || row.nestedParentToolCallId) continue;
    const source = row.turnId === target ? continuationSource(row) : undefined;
    if (source) {
      target = source.requestId;
      continue;
    }
    if (row.turnId === target && row.role === "tool" && !source) {
      // Delegate exact barrier matching to requestPrompt: if slicing from
      // `index` already resolves undefined even with a synthetic leading user
      // prompt, an unlinked automatic completion barrier stopped the scan.
      const probe: UiMessage = {
        id: "__probe__",
        role: "user",
        content: "probe",
        createdAt: row.createdAt,
        turnId: target,
      };
      if (!requestPrompt([probe, ...messages.slice(index, answerIndex + 1)], answerIndex - index + 1)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Resolve the canonical uncapped user prompt that owns an assistant turn
 * without pulling the entire session history across IPC.
 */
export async function resolveRetryPromptRoot(
  { get }: Pick<StoreAccess, "get">,
  read: ReadActionSession,
  assistantMessageId: string,
): Promise<UiMessage | null> {
  const state = get();
  const sessionId = state.activeSessionId;
  if (!sessionId || state.isRunning) return null;
  const history = state.sessionHistory[sessionId];

  let rootId: string | undefined;
  const liveIndex = state.messages.findIndex(
    (candidate) => candidate.id === assistantMessageId,
  );
  if (liveIndex >= 0) {
    if (state.messages[liveIndex].role !== "assistant") return null;
    const liveRoot = requestPrompt(state.messages, liveIndex);
    if (liveRoot) {
      if (liveRoot.sessionMessage) return null;
      if (!history?.hasMoreBefore && !history?.contentLimited) return liveRoot;
      rootId = liveRoot.id;
    } else if (
      !history?.hasMoreBefore ||
      hitUnlinkedCompletionBarrier(state.messages, liveIndex)
    ) {
      return null;
    }
  }

  if (!rootId && liveIndex < 0) {
    const viewMessages = state.transcriptViews?.[sessionId]?.messages;
    const viewIndex = viewMessages
      ? viewMessages.findIndex((candidate) => candidate.id === assistantMessageId)
      : -1;
    if (viewIndex >= 0 && viewMessages) {
      if (viewMessages[viewIndex].role !== "assistant") return null;
      const viewRoot = requestPrompt(viewMessages, viewIndex);
      if (viewRoot) {
        if (viewRoot.sessionMessage) return null;
        rootId = viewRoot.id;
      } else if (
        !state.transcriptViews?.[sessionId]?.hasMoreBefore ||
        hitUnlinkedCompletionBarrier(viewMessages, viewIndex)
      ) {
        return null;
      }
    }
  }

  if (!rootId) {
    let around: { session: SessionDetail | null };
    try {
      around = await read(sessionId, {
        messageAround: assistantMessageId,
        messageLimit: TRANSCRIPT_PAGE_SIZE,
        contentLimit: TRANSCRIPT_CONTENT_LIMIT,
      });
    } catch (error) {
      return reportActionReadError(get, sessionId, error);
    }
    if (!around.session || actionSnapshotStale(get, sessionId, state.messages)) {
      return null;
    }
    let windowMessages = around.session.messages ?? [];
    let targetIndex = windowMessages.findIndex(
      (candidate) => candidate.id === assistantMessageId,
    );
    if (targetIndex < 0 || windowMessages[targetIndex].role !== "assistant") {
      return null;
    }
    let candidate = requestPrompt(windowMessages, targetIndex);
    let cursor = around.session.messageStart ?? 0;
    let hasMore = around.session.hasMoreBefore === true;
    while (
      !candidate &&
      hasMore &&
      cursor > 0 &&
      !hitUnlinkedCompletionBarrier(windowMessages, targetIndex)
    ) {
      let older: { session: SessionDetail | null };
      try {
        older = await read(sessionId, {
          messageBefore: cursor,
          messageLimit: TRANSCRIPT_PAGE_SIZE,
          contentLimit: 1,
        });
      } catch (error) {
        return reportActionReadError(get, sessionId, error);
      }
      if (!older.session || actionSnapshotStale(get, sessionId, state.messages)) {
        return null;
      }
      const olderRows = older.session.messages ?? [];
      const nextStart = older.session.messageStart ?? 0;
      if (olderRows.length === 0 || nextStart >= cursor) break;
      windowMessages = [...olderRows, ...windowMessages];
      targetIndex += olderRows.length;
      candidate = requestPrompt(windowMessages, targetIndex);
      cursor = nextStart;
      hasMore = older.session.hasMoreBefore === true;
    }
    if (!candidate || candidate.sessionMessage) return null;
    rootId = candidate.id;
  }

  let detail: { session: SessionDetail | null };
  try {
    detail = await read(sessionId, { messageAround: rootId, messageLimit: 1 });
  } catch (error) {
    return reportActionReadError(get, sessionId, error);
  }
  if (actionSnapshotStale(get, sessionId, state.messages)) return null;
  const fullRoot = detail.session?.messages?.find(
    (candidate) => candidate.id === rootId,
  );
  return fullRoot?.role === "user" && !fullRoot.sessionMessage ? fullRoot : null;
}

/** Reload only the bounded tail window when a prompt rewrite fails after send. */
export async function readBoundedTailRecovery(
  read: ReadActionSession,
  sessionId: string,
): Promise<{ messages: UiMessage[]; window: SessionHistoryWindow } | null> {
  const detail = await read(sessionId, {
    messageLimit: TRANSCRIPT_PAGE_SIZE,
    contentLimit: TRANSCRIPT_CONTENT_LIMIT,
  });
  if (!detail.session) return null;
  return {
    messages: detail.session.messages ?? [],
    window: {
      messageStart: detail.session.messageStart ?? 0,
      hasMoreBefore: detail.session.hasMoreBefore === true,
      contentLimited: true,
    },
  };
}
