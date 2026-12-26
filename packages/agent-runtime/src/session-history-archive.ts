import { ErrorCodes, type ContextCompactionRecord, type UiMessage } from "@pi-desktop/shared";
import { hydrateAttachmentHistory, type AttachmentHistoryContext } from "./attachment-history.js";
import {
  isReadOnlyToolName,
  summarizeReadToolRow,
  type DelegationChain,
  type DelegationReadSummary,
} from "./delegation-history.js";

const PAGE_MESSAGES = 32;
// A settled delegation snapshot rewrites a non-tail Task row, which replaces
// the transcript's window revision while a reader is still paging. The read
// then restarts from the tail instead of failing the whole restore; every
// other window failure stays loud.
const MAX_HISTORY_PAGING_RESTARTS = 2;

function historyWindowChanged(error: unknown): boolean {
  const failure = error as { errorCode?: unknown; data?: { errorCode?: unknown } } | null;
  return (failure?.data?.errorCode ?? failure?.errorCode) === ErrorCodes.SESSION_HISTORY_CHANGED;
}

function isJsonStructurallyEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      if (!isJsonStructurallyEqual(left[index], right[index])) return false;
    }
    return true;
  }
  if (typeof left === "object") {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
    const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false;
      if (!isJsonStructurallyEqual(leftRecord[key], rightRecord[key])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Drop redundant JSON-serialized `content` on archived child tool rows when
 * `toolResult` already holds the exact same structured payload, matching live
 * `toolRowFromEnvelope` rows and avoiding double heap retention.
 */
function compactArchivedTaskRow(message: UiMessage): UiMessage {
  if (
    message.role !== "tool" ||
    !message.parentToolCallId ||
    message.toolResult === undefined ||
    typeof message.content !== "string" ||
    message.content.length === 0
  ) {
    return message;
  }
  const trimmed = message.content.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return message;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isJsonStructurallyEqual(parsed, message.toolResult)) {
      return { ...message, content: "" };
    }
  } catch {
    // Plain-text or legacy content: keep intact.
  }
  return message;
}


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

type PageReadOptions = {
  accept?: (message: UiMessage) => boolean;
  project?: (message: UiMessage) => UiMessage;
};

/** Read an uncapped transcript through restartable physical windows. When a
 * concurrent rewrite invalidates the frozen window revision, the pages read so
 * far are discarded and paging restarts from the tail, bounded. */
async function readFilteredSessionHistoryPages(
  host: HistoryHost,
  sessionId: string,
  options: PageReadOptions = {},
): Promise<{ history: UiMessage[]; compaction?: ContextCompactionRecord } | null> {
  for (let attempt = 0; ; attempt++) {
    let messageLimit = PAGE_MESSAGES;
    let messageBefore: number | undefined;
    let messageRevision: string | undefined;
    let compaction: ContextCompactionRecord | undefined;
    const newestById = new Map<string, UiMessage>();

    try {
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
          if (options.accept && !options.accept(message)) continue;
          const newest = newestById.get(message.id);
          newestById.delete(message.id);
          newestById.set(message.id, newest ?? (options.project ? options.project(message) : message));
        }
        if (!hasMoreBefore) break;
        messageBefore = messageStart;
      }

      return { history: Array.from(newestById.values()).reverse(), ...(compaction ? { compaction } : {}) };
    } catch (error) {
      if (attempt >= MAX_HISTORY_PAGING_RESTARTS || !historyWindowChanged(error)) throw error;
    }
  }
}

/** Read an uncapped transcript through restartable physical windows. */
export async function readSessionHistoryPages(
  host: HistoryHost,
  sessionId: string,
  taskRowsOnly = false,
): Promise<{ history: UiMessage[]; compaction?: ContextCompactionRecord } | null> {
  return readFilteredSessionHistoryPages(
    host,
    sessionId,
    taskRowsOnly
      ? {
          accept: (message) =>
            message.role === "user" || message.toolName === "Task" || Boolean(message.parentToolCallId),
          project: compactArchivedTaskRow,
        }
      : {},
  );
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

export type ArchivedTaskIndex = {
  rows: UiMessage[];
  readSummaries: Map<string, DelegationReadSummary>;
};

/**
 * Build the lightweight delegation status index needed by `TaskList` and
 * resume authorization without retaining archived child tool bodies in memory.
 */
export async function readArchivedTaskIndex(
  host: HistoryHost,
  sessionId: string,
): Promise<ArchivedTaskIndex> {
  const readSummaries = new Map<string, DelegationReadSummary>();
  const pages = await readFilteredSessionHistoryPages(host, sessionId, {
    accept: (message) => {
      if (
        message.role === "tool" &&
        message.toolName === "Task" &&
        !message.parentToolCallId &&
        !message.nestedParentToolCallId
      ) {
        return true;
      }
      return (
        typeof message.parentToolCallId === "string" &&
        message.role === "tool" &&
        typeof message.toolName === "string" &&
        isReadOnlyToolName(message.toolName)
      );
    },
    project: (message) => {
      if (!message.parentToolCallId) return message;
      const summary = summarizeReadToolRow(message);
      if (summary) readSummaries.set(message.id, summary);
      return {
        id: message.id,
        role: "tool",
        content: "",
        createdAt: message.createdAt,
        toolName: message.toolName,
        parentToolCallId: message.parentToolCallId,
        agentName: message.agentName,
      };
    },
  });
  if (!pages) {
    throw Object.assign(new Error("session not found while restoring history"), {
      errorCode: ErrorCodes.SESSION_NOT_FOUND,
    });
  }
  return { rows: pages.history, readSummaries };
}

/**
 * Fetch only the selected delegation chain's archived rows when resuming it,
 * leaving unrelated chains' tool bodies unloaded and deduplicating duplicate JSON.
 */
export async function readArchivedChainRows(
  host: HistoryHost,
  sessionId: string,
  chain: Pick<DelegationChain, "toolCallIds" | "agentName" | "originalTask">,
): Promise<UiMessage[]> {
  const callIds = new Set(chain.toolCallIds);
  const firstCallId = chain.toolCallIds[0];
  const pages = await readFilteredSessionHistoryPages(host, sessionId, {
    accept: (message) => {
      if (
        typeof message.parentToolCallId === "string" &&
        callIds.has(message.parentToolCallId) &&
        message.agentName === chain.agentName
      ) {
        return true;
      }
      return (
        !chain.originalTask &&
        firstCallId !== undefined &&
        message.role === "tool" &&
        message.toolName === "Task" &&
        message.toolCallId === firstCallId &&
        !message.parentToolCallId &&
        !message.nestedParentToolCallId
      );
    },
    project: compactArchivedTaskRow,
  });
  if (!pages) {
    throw Object.assign(new Error("session not found while restoring history"), {
      errorCode: ErrorCodes.SESSION_NOT_FOUND,
    });
  }
  return hydrateAttachmentHistory(pages.history, { supportsVision: false });
}

/**
 * Fetch only top-level user prompt rows from the archive when verifying a
 * verbatim `Task(userRequest)` quote against pre-compaction turns.
 */
export async function readArchivedUserPrompts(
  host: HistoryHost,
  sessionId: string,
): Promise<UiMessage[]> {
  const pages = await readFilteredSessionHistoryPages(host, sessionId, {
    accept: (message) =>
      message.role === "user" && !message.parentToolCallId && !message.sessionMessage,
  });
  if (!pages) {
    throw Object.assign(new Error("session not found while restoring history"), {
      errorCode: ErrorCodes.SESSION_NOT_FOUND,
    });
  }
  return pages.history;
}
