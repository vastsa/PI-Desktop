import { isRacpError, type RacpCursor, type RacpEventEnvelope, type RacpSessionSnapshot } from "@pi-desktop/shared/racp";

import type { RacpClient } from "./client.js";
import { createRacpSubscriptions } from "./subscriptions.js";

export type RacpFeedOptions = {
  client: Pick<RacpClient, "request">;
  /** Replace the session's state: the first view, or replay could not close a gap. */
  onSnapshot: (snapshot: RacpSessionSnapshot) => void;
  /** Apply one event, in order and without duplicates. */
  onEvent: (envelope: RacpEventEnvelope) => void;
  /** Host events were missed; refetch lists. */
  onHostResync?: () => void;
  onError?: (error: unknown, sessionId?: string) => void;
};

/**
 * Keeps a set of session streams and the Host stream current. It resumes from a
 * cursor when the Host can replay and falls back to a snapshot when it cannot,
 * so a view only handles "replace" and "apply". Wire `handle`, `closed` and
 * `reconnected` to the matching `RacpClient` options.
 */
export function createRacpFeed(options: RacpFeedOptions) {
  const { client } = options;
  const watched = new Set<string | undefined>();
  let queue = Promise.resolve();
  let disposed = false;
  const report = (error: unknown, sessionId?: string) => { if (!disposed) options.onError?.(error, sessionId); };
  const enqueue = (work: () => Promise<void>) => {
    const result = queue.then(() => (disposed ? undefined : work()));
    queue = result.catch(() => undefined);
    return result;
  };
  const recover = (sessionId?: string) => {
    void enqueue(() => open(sessionId)).catch((error) => report(error, sessionId));
  };
  const subscriptions = createRacpSubscriptions({
    client, alive: () => !disposed, handle: options.onEvent, recover, log: (_message, error) => report(error),
  });

  async function open(sessionId: string | undefined, cursor?: RacpCursor): Promise<void> {
    if (!watched.has(sessionId)) return;
    await subscriptions.remove(sessionId);
    if (cursor && await subscriptions.subscribe(sessionId, cursor)) return;
    if (sessionId === undefined) {
      if (cursor) await subscriptions.remove();
      await subscriptions.subscribe();
      options.onHostResync?.();
      return;
    }
    // Events may outrun the snapshot's cursor once; a second gap is a failure.
    for (let attempt = 0; attempt < 2 && watched.has(sessionId); attempt += 1) {
      await subscriptions.remove(sessionId);
      const { snapshot } = await client.request<{ snapshot?: RacpSessionSnapshot }>("session/attach", { sessionId, includeSnapshot: true });
      if (!snapshot) throw new Error("session/attach returned no snapshot");
      options.onSnapshot(snapshot);
      if (await subscriptions.subscribe(sessionId, snapshot.cursor)) return;
    }
    if (watched.has(sessionId)) throw new Error(`event stream for ${sessionId} could not be recovered`);
  }

  return {
    /** Follow a session, resuming from a saved cursor when the Host still can. */
    watch(sessionId: string, cursor?: RacpCursor): Promise<void> {
      watched.add(sessionId);
      return enqueue(() => open(sessionId, cursor));
    },
    unwatch(sessionId: string): Promise<void> {
      watched.delete(sessionId);
      return enqueue(() => subscriptions.remove(sessionId));
    },
    watchHost(cursor?: RacpCursor): Promise<void> {
      watched.add(undefined);
      return enqueue(() => open(undefined, cursor));
    },
    /** Positions to persist, so a later launch resumes instead of refetching. */
    cursors(): { host?: RacpCursor; sessions: Record<string, RacpCursor> } {
      const host = subscriptions.get()?.cursor;
      const sessions = [...subscriptions.streams.values()].flatMap(({ sessionId, cursor }) =>
        sessionId !== undefined && cursor ? [[sessionId, cursor] as const] : []);
      return { ...(host ? { host } : {}), sessions: Object.fromEntries(sessions) };
    },
    /** `RacpClient` `onEvent`. */
    handle: (envelope: RacpEventEnvelope): void => subscriptions.handle(envelope),
    /** `RacpClient` `onSubscriptionClosed`. */
    closed: (notice: { subscriptionId: string }): void => subscriptions.closed(notice.subscriptionId),
    /** `RacpClient` `onReconnected`: continue every stream where it stopped. */
    reconnected(): Promise<void> {
      return enqueue(async () => {
        const saved = new Map([...watched].map((id) => [id, subscriptions.get(id)?.cursor]));
        await subscriptions.clear(true);
        for (const [id, cursor] of saved) {
          try {
            await open(id, cursor);
          } catch (error) {
            // A conversation deleted meanwhile is its own problem, not the connection's.
            if (id === undefined || !isRacpError(error) || error.retriable) throw error;
            report(error, id);
          }
        }
      });
    },
    async dispose(): Promise<void> {
      disposed = true;
      watched.clear();
      await subscriptions.clear(true);
    },
  };
}
export type RacpFeed = ReturnType<typeof createRacpFeed>;
