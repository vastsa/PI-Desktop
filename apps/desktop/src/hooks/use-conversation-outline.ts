import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { UiMessage } from "@pi-desktop/shared";
import { api } from "../lib/api";
import { mergeOutlineMessages } from "../lib/conversation-minimap";
import { EMPTY_TRANSCRIPT } from "../lib/transcript-reading";
import { useAppStore } from "../stores/app-store";

export function useConversationOutline(sessionId: string, visible: boolean, running: boolean, reading: UiMessage[]) {
  const live = useAppStore(state => state.activeSessionId === sessionId
    ? state.messages : state.retainedTranscripts[sessionId] ?? EMPTY_TRANSCRIPT);
  const partial = useAppStore(state => state.sessionHistory[sessionId]?.hasMoreBefore === true);
  const [history, setHistory] = useState<UiMessage[]>(EMPTY_TRANSCRIPT);
  const [generation, refresh] = useReducer((value: number) => value + 1, 0);
  const loaded = useRef<{ generation: number; revision: UiMessage[] | null } | null>(null);
  const revision = running ? null : live;
  useEffect(() => {
    if (!partial) {
      loaded.current = null;
      setHistory(EMPTY_TRANSCRIPT);
      return;
    }
    if (!visible) return;
    if (loaded.current?.generation === generation && (!revision || revision === loaded.current.revision)) return;
    let current = true;
    void api.getSessionOutline(sessionId).then(({ messages }) => {
      if (!current) return;
      loaded.current = { generation, revision };
      setHistory(messages);
    }).catch(error => {
      if (!current) return;
      useAppStore.getState().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    });
    return () => { current = false; };
  }, [sessionId, visible, partial, revision, generation]);
  const messages = useMemo(() => partial ? mergeOutlineMessages(history, live) : live, [history, live, partial]);
  return { messages: partial && !history.length && reading.length > live.length ? reading : messages, refresh };
}
