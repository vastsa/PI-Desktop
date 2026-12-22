import type { UiMessage } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { sessionReadLooksEmpty } from "../../lib/session-transcript-read";
import type { SessionHistoryWindow } from "../app-state";
import { estimateTranscriptBytes } from "./transcript-size";

const PREVIEW_LIMIT = 4;
const PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_PENDING = 2;

type Preview = { messages: UiMessage[]; window: SessionHistoryWindow };

/** Speculative reads cannot displace visited history or satisfy a foreground read. */
export function createSessionPreviews(eligible: (id: string) => boolean, contentLimit: number) {
  const ready = new Map<string, Preview>();
  const pending = new Map<string, Promise<void>>();
  let inFlight = 0;

  function forget(id: string) {
    ready.delete(id);
    // Revoke the writer now, but keep counting its IPC until it settles.
    pending.delete(id);
  }

  async function prefetch(id: string) {
    if (!id || ready.has(id) || !eligible(id)) return;
    const active = pending.get(id);
    if (active) return active;
    if (inFlight >= MAX_PENDING) return;

    const request = api.getSession(id, { messageLimit: 30, contentLimit }).then(({ session }) => {
      if (pending.get(id) !== request || !eligible(id) || !session || sessionReadLooksEmpty(session)) return;
      const messages = session.messages ?? [];
      let bytes = estimateTranscriptBytes(messages);
      if (bytes > PREVIEW_BYTES) return;
      for (const entry of ready.values()) bytes += estimateTranscriptBytes(entry.messages);
      for (const [key, entry] of ready) {
        if (ready.size < PREVIEW_LIMIT && bytes <= PREVIEW_BYTES) break;
        bytes -= estimateTranscriptBytes(entry.messages);
        ready.delete(key);
      }
      ready.set(id, {
        messages,
        window: {
          messageStart: session.messageStart ?? 0,
          hasMoreBefore: session.hasMoreBefore === true,
          contentLimited: true,
        },
      });
    });
    inFlight++;
    pending.set(id, request);
    try {
      await request;
    } finally {
      inFlight--;
      if (pending.get(id) === request) pending.delete(id);
    }
  }

  function take(id: string) {
    const preview = ready.get(id);
    forget(id);
    return preview && eligible(id) ? preview : undefined;
  }

  return { prefetch, take, forget };
}
