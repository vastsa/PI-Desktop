import type { RacpItemSummary, RacpSession, RacpSessionSnapshot, SessionDetail, UiMessage } from "@pi-desktop/shared";
import type { RemoteRacpClient } from "./remote-backend.js";
import type { HistoryPage } from "@pi-desktop/agent-host";
import { racpSessionToSummary } from "./remote-transcript.js";

export type RemoteHistoryReadOptions = { messageBefore?: number; messageLimit?: number; messageAround?: string };
type Cursor = { itemId: string } | { offset: number; forward: boolean };
// Process-wide virtual offsets avoid reusing a cursor after reconnect/re-pair.
let nextCursor = 2 ** 48;
const MAX_CURSORS = 1024;
const PAGE_LIMIT = 200;
const MAX_OUTLINE_PAGES = 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function outlineMessage(item: RacpItemSummary): UiMessage {
  const row = item.content;
  if (!isRecord(row) || typeof item.id !== "string" || !item.id || item.id !== row.id ||
      typeof item.turnId !== "string" || typeof item.createdAt !== "string" ||
      typeof row.content !== "string" || row.content.length > 560 || Array.from(row.content).length > 280) {
    throw new Error("Invalid remote outline entry");
  }
  const fields = { id: item.id, turnId: item.turnId || undefined, createdAt: item.createdAt, content: row.content };
  if (row.role === "user" || row.role === "assistant") return { ...fields, role: row.role };
  const details = isRecord(row.toolResult) && row.toolResult.details;
  if (row.role !== "tool" || row.toolCallId !== item.id || !isRecord(details) ||
      (row.toolName !== "BashOutput" && row.toolName !== "TaskReport") ||
      typeof details.sourceTurnId !== "string" || !details.sourceTurnId || details.sourceTurnId.length > 128 ||
      (details.requestId !== undefined && (typeof details.requestId !== "string" || details.requestId.length > 128))) {
    throw new Error("Invalid remote outline source");
  }
  return {
    ...fields, role: "tool", toolName: row.toolName, toolCallId: item.id,
    toolResult: { details: {
      sourceTurnId: details.sourceTurnId, requestId: details.requestId,
      automaticBackgroundCompletion: details.automaticBackgroundCompletion === true,
      automaticSubagentCompletion: details.automaticSubagentCompletion === true,
    } },
  };
}

/** Adapt numeric Desktop history windows to bounded, session-owned RACP cursors. */
export function createRemoteHistory(options: {
  client: RemoteRacpClient;
  hostLabel?: string;
  onSnapshot?: (snapshot: RacpSessionSnapshot) => void;
}) {
  const cursors = new Map<number, Cursor & { sessionId: string }>();
  function remember(sessionId: string, cursor: Cursor) {
    const token = nextCursor--;
    cursors.set(token, { sessionId, ...cursor });
    if (cursors.size > MAX_CURSORS) cursors.delete(cursors.keys().next().value!);
    return token;
  }
  return {
    async outline(sessionId: string) {
      const messages: UiMessage[] = [];
      const ids = new Set<string>();
      for (let outlineOffset = 0; outlineOffset < PAGE_LIMIT * MAX_OUTLINE_PAGES; outlineOffset += PAGE_LIMIT) {
        const page = await options.client.request<HistoryPage>("session/history", {
          sessionId, limit: PAGE_LIMIT, navigation: { outlineOffset },
        });
        if (!page.navigation) return { messages: [] };
        if (!("outline" in page.navigation) || page.navigation.outline !== true || !Array.isArray(page.items) ||
            page.items.length > PAGE_LIMIT || typeof page.hasMore !== "boolean") throw new Error("Invalid remote outline page");
        for (const item of page.items) {
          const row = outlineMessage(item);
          if (ids.has(row.id)) throw new Error("Invalid remote outline: repeated entry");
          ids.add(row.id);
          messages.push(row);
        }
        if (!page.hasMore) return { messages };
      }
      throw new Error("Invalid remote outline: page limit exceeded");
    },
    async read(remoteId: string, hostId: string, input: RemoteHistoryReadOptions = {}): Promise<SessionDetail> {
      const limit = Number.isFinite(input.messageLimit)
        ? Math.max(1, Math.min(PAGE_LIMIT, Math.floor(input.messageLimit!))) : 100;
      let session: RacpSession;
      let items: RacpItemSummary[];
      let hasMore: boolean;
      const cursor = input.messageBefore === undefined ? undefined : cursors.get(input.messageBefore);
      if (input.messageBefore !== undefined && cursor?.sessionId !== remoteId) {
        throw Object.assign(new Error("remote history cursor expired; reopen the conversation"), { errorCode: "INVALID_ARGUMENT" });
      }
      const navigation = cursor && "offset" in cursor ? { end: cursor.offset + (cursor.forward ? limit : 0) }
        : input.messageAround ? { around: input.messageAround } : undefined;
      if (navigation) {
        const [page, metadata] = await Promise.all([
          options.client.request<HistoryPage>("session/history", { sessionId: hostId, navigation, limit }),
          options.client.request<{ session: RacpSession }>("session/get", { sessionId: hostId }),
        ]);
        const range = page.navigation;
        if (!range || !("start" in range) || !Number.isSafeInteger(range.start) || range.start < 0 ||
            !Number.isSafeInteger(range.end) || range.end < range.start || typeof range.hasMoreAfter !== "boolean" ||
            !Array.isArray(page.items) || page.items.length > limit) throw new Error("Remote history navigation unavailable");
        return {
          ...racpSessionToSummary(remoteId, metadata.session, page.items.length, options.hostLabel),
          messages: page.items.map(item => item.content as UiMessage),
          messageStart: page.hasMore ? remember(remoteId, { offset: range.start, forward: false }) : 0,
          messageEnd: range.hasMoreAfter ? remember(remoteId, { offset: range.end, forward: true }) : undefined,
          hasMoreBefore: page.hasMore, hasMoreAfter: range.hasMoreAfter,
        };
      }
      if (cursor && "itemId" in cursor) {
        const [page, metadata] = await Promise.all([
          options.client.request<{ items: RacpItemSummary[]; hasMore: boolean }>("session/history", {
            sessionId: hostId, beforeItemId: cursor.itemId, limit,
          }),
          options.client.request<{ session: RacpSession }>("session/get", { sessionId: hostId }),
        ]);
        session = metadata.session;
        items = page.items;
        hasMore = page.hasMore && items.length > 0;
      } else {
        const result = await options.client.request<{ snapshot?: RacpSessionSnapshot }>("session/attach", {
          sessionId: hostId, includeSnapshot: true,
        });
        const snapshot = result.snapshot;
        if (!snapshot) throw Object.assign(new Error("remote host returned no snapshot"), { errorCode: "INTERNAL" });
        options.onSnapshot?.(snapshot);
        session = snapshot.session;
        const merged = new Map(snapshot.items.map((item) => [item.id, item]));
        for (const item of snapshot.activeItems ?? []) merged.set(item.id, item);
        items = [...merged.values()];
        hasMore = snapshot.hasMoreHistory || items.length > limit;
        items = items.slice(-limit);
      }
      let messageStart = 0;
      if (hasMore && items[0]) {
        messageStart = remember(remoteId, { itemId: items[0].id });
      }
      return {
        ...racpSessionToSummary(remoteId, session, items.length, options.hostLabel),
        messages: items.map((item) => item.content as UiMessage),
        messageStart, hasMoreBefore: hasMore, hasMoreAfter: false,
      };
    },
  };
}
