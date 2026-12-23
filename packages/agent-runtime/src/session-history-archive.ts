import { ErrorCodes, type ContextCompactionRecord, type UiMessage } from "@pi-desktop/shared";
import { hydrateAttachmentHistory, type AttachmentHistoryContext } from "./attachment-history.js";

const PAGE_MESSAGES = 32;

type HistoryRequest = { id: string; messageLimit: number; messageBefore?: number; messageRevision: string | null };
type HistoryWindow = {
  messages: UiMessage[];
  messageStart: number;
  messageEnd: number;
  messageRevision: string;
  hasMoreBefore: boolean;
  compaction?: ContextCompactionRecord;
};
type HistoryHost = { call<T>(method: string, params: HistoryRequest): Promise<T> };
type RestoreOptions = {
  attachmentContext: AttachmentHistoryContext;
  currentPrompt?: string;
  userMessageId?: string;
  hostStartedTurn?: boolean;
  backgroundCompletionId?: string;
  taskRowsOnly?: boolean;
};

/** Read an uncapped transcript through restartable physical windows. */
export async function readSessionHistoryPages(
  host: HistoryHost,
  sessionId: string,
  taskRowsOnly = false,
): Promise<{ history: UiMessage[]; compaction?: ContextCompactionRecord } | null> {
  let messageLimit = PAGE_MESSAGES;
  let messageBefore: number | undefined;
  let messageRevision: string | undefined;
  let compaction: ContextCompactionRecord | undefined;
  const newestById = new Map<string, UiMessage>();

  for (;;) {
    let page: HistoryWindow | null | undefined;
    try {
      const detail = await host.call<{ session?: HistoryWindow | null }>("session.get", {
        id: sessionId,
        messageLimit,
        messageRevision: messageRevision ?? null,
        ...(messageBefore !== undefined ? { messageBefore } : {}),
      });
      page = detail.session;
    } catch (error) {
      const failure = error as { errorCode?: unknown; data?: { errorCode?: unknown } } | null;
      if ((failure?.data?.errorCode ?? failure?.errorCode) !== ErrorCodes.LIMIT_EXCEEDED) throw error;
      if (messageLimit === 1) {
        throw Object.assign(new Error("Session history exceeds the RPC response limit even with a single message", { cause: error }), {
          errorCode: ErrorCodes.LIMIT_EXCEEDED,
        });
      }
      messageLimit = Math.max(1, Math.floor(messageLimit / 2));
      continue;
    }
    if (!page) {
      if (messageBefore === undefined) return null;
      throw Object.assign(new Error("session not found while restoring history"), { errorCode: ErrorCodes.SESSION_NOT_FOUND });
    }
    const { messages, messageStart, messageEnd, hasMoreBefore, messageRevision: revision } = page;
    if (
      typeof revision !== "string" || !revision || (messageRevision !== undefined && revision !== messageRevision) ||
      !Number.isSafeInteger(messageStart) || !Number.isSafeInteger(messageEnd) ||
      messageStart < 0 || messageEnd < messageStart || messageEnd - messageStart > messageLimit ||
      hasMoreBefore !== (messageStart > 0) || !Array.isArray(messages) ||
      messages.length > messageEnd - messageStart ||
      (messageBefore !== undefined && (messageEnd !== messageBefore || messageStart >= messageBefore))
    ) {
      throw Object.assign(new Error("Invalid or changed transcript window while restoring session history"), {
        errorCode: ErrorCodes.INTERNAL,
      });
    }
    // The successful tail read freezes the original prefix and active checkpoint.
    if (messageBefore === undefined) {
      messageRevision = revision;
      compaction = page.compaction ?? undefined;
    }

    // Match host-core's first-position, last-payload deduplication across physical pages.
    // Moving duplicate keys avoids retaining an additional copy of their old payloads.
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (taskRowsOnly && !(message.role === "user" || message.toolName === "Task" || message.parentToolCallId)) continue;
      const newest = newestById.get(message.id);
      newestById.delete(message.id);
      newestById.set(message.id, newest ?? message);
    }
    if (!hasMoreBefore) break;
    messageBefore = messageStart;
  }

  return { history: Array.from(newestById.values()).reverse(), ...(compaction ? { compaction } : {}) };
}

/** Restore raw model or delegation data with the caller's attachment semantics. */
export async function readArchivedSessionHistory(
  host: HistoryHost,
  sessionId: string,
  options: RestoreOptions,
): Promise<{ history: UiMessage[]; compaction?: ContextCompactionRecord }> {
  const pages = await readSessionHistoryPages(host, sessionId, options.taskRowsOnly);
  if (!pages) throw Object.assign(new Error("session not found while restoring history"), { errorCode: ErrorCodes.SESSION_NOT_FOUND });
  const { history: messages, compaction } = pages;
  // Exclude prompt rows before computing the shared attachment budget.
  const restored = messages.filter(message => message.id !== options.backgroundCompletionId &&
    !(options.currentPrompt !== undefined && message.role === "user" && message.id === options.userMessageId));

  const history = await hydrateAttachmentHistory(restored, options.attachmentContext);
  // Older callers without a stable ID match the last user row by content.
  // An automatic continuation has no current user row to remove.
  if (options.currentPrompt !== undefined && !options.userMessageId && !options.hostStartedTurn) {
    const last = history.at(-1);
    if (last?.role === "user" && last.content === options.currentPrompt) history.pop();
  }
  return { history, ...(compaction ? { compaction } : {}) };
}


export async function readArchivedTaskRows(host: HistoryHost, sessionId: string): Promise<UiMessage[]> {
  return (await readArchivedSessionHistory(host, sessionId, { attachmentContext: { supportsVision: false }, taskRowsOnly: true })).history;
}
