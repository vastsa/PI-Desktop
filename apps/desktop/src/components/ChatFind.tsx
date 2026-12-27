import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { useTranscriptView } from "../hooks/use-transcript-view";
import { foldSearchText } from "../lib/session-search";
import { IconArrowDown, IconArrowUp, IconChevronDown, IconChevronUp, IconClose, IconSearch } from "./icons";
import { Input, TooltipButton } from "./ui";

type Selection = { text: string; id?: string; requestId: number };

export function openChatFind(event: KeyboardEvent) {
  if (event.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
  if (event.target instanceof Element &&
      event.target.closest('.work-panel, [role="dialog"], .monaco-editor, .cm-editor')) return;
  const pane = document.querySelector('.chat-surface:not(.session-switching) [data-session-pane][data-visible="true"]');
  if (!pane) return;
  event.preventDefault();
  pane.dispatchEvent(new Event("find-in-chat"));
}

export function useChatFind(
  pane: RefObject<HTMLDivElement | null>,
  visible: boolean,
  sessionId: string,
  transcript: ReturnType<typeof useTranscriptView>,
  loadPage: (sessionId: string, direction: "before" | "after") => Promise<void>,
) {
  const input = useRef<HTMLInputElement>(null);
  const restore = useRef<HTMLElement | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  // Keep local requests distinct from positive global-search request IDs.
  const sequence = useRef(0);
  useLayoutEffect(() => {
    const node = pane.current;
    if (!visible || !node) {
      setSelection(null);
      return;
    }
    const open = () => {
      if (input.current) {
        input.current.focus();
        input.current.select();
        return;
      }
      restore.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setSelection({ text: "", requestId: --sequence.current });
    };
    node.addEventListener("find-in-chat", open);
    return () => {
      node.removeEventListener("find-in-chat", open);
      restore.current = null;
    };
  }, [pane, visible, sessionId]);

  const query = selection?.text.trim() ?? "";
  const matches = useMemo(() => {
    if (!query) return [];
    const needle = foldSearchText(query);
    return transcript.messages.filter(message =>
      !message.parentToolCallId && !message.modelSystem &&
      (message.role === "user" || message.role === "assistant") &&
      foldSearchText(message.content).includes(needle));
  }, [query, transcript.messages]);
  const selected = matches.findIndex(message => message.id === selection?.id);
  const index = selected < 0 ? matches.length - 1 : selected;
  const messageId = matches[index]?.id;
  const requestId = selection?.requestId;
  const target = useMemo(() => messageId && requestId !== undefined
    ? { sessionId, messageId, requestId, query } : null, [sessionId, messageId, requestId, query]);
  const close = useCallback(() => {
    setSelection(null);
    if (document.activeElement === document.body ||
        input.current?.parentElement?.contains(document.activeElement)) {
      restore.current?.focus({ preventScroll: true });
    }
    restore.current = null;
  }, []);
  const open = visible && selection !== null;
  useLayoutEffect(() => {
    if (!open) return;
    // Let the focused control consume Escape before the app's window shortcuts.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[aria-modal="true"]:not([hidden]), dialog[open]')) return;
      if (event.target instanceof Element && event.target !== document.body &&
          !event.target.closest('.chat-surface') && event.target !== document.documentElement) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [close, open]);

  if (!visible || !selection) return null;

  const move = (delta: number) => {
    if (!matches.length) return;
    const id = matches[(index + delta + matches.length) % matches.length].id;
    setSelection({ text: selection.text, id, requestId: --sequence.current });
    input.current?.focus();
  };
  const bar = <ChatFindBar text={selection.text} index={index} count={matches.length}
    input={input} move={move} close={close}
    onChange={text => setSelection({ text, requestId: --sequence.current })}
    loading={transcript.loading}
    earlier={transcript.hasMoreBefore ? () => void loadPage(sessionId, "before") : undefined}
    later={transcript.hasMoreAfter ? () => void loadPage(sessionId, "after") : undefined} />;
  return { bar, target, close };
}

// The release guide renders this controlled view without mounting the live
// transcript hook, registering document shortcuts or taking keyboard focus.
export function ChatFindBar({ text, index, count, input, onChange, move, close, loading, earlier, later }: {
  text: string;
  index: number;
  count: number;
  input?: RefObject<HTMLInputElement | null>;
  onChange?: (text: string) => void;
  move?: (delta: number) => void;
  close?: () => void;
  loading?: boolean;
  earlier?: () => void;
  later?: () => void;
}) {
  const { t } = useTranslation();
  const query = text.trim();
  const label = t("settings.shortcutAction.findInChat");
  const action = (title: string, Icon: typeof IconClose, run?: () => void, disabled = false) => (
    <TooltipButton className="icon-btn" ariaLabel={title} tooltip={title} disabled={disabled} onClick={run}>
      <Icon size={15} aria-hidden />
    </TooltipButton>
  );
  return (
    <div className="chat-find" role="search" aria-label={label} onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (!move || event.key !== "Enter" || event.target !== input?.current) return;
      move(event.shiftKey ? -1 : 1);
      event.preventDefault();
      event.stopPropagation();
    }}>
      <IconSearch size={14} aria-hidden />
      <Input ref={input} autoFocus={!!input} aria-label={label} placeholder={label} value={text}
        readOnly={!onChange} onChange={event => onChange?.(event.target.value)} />
      <span role="status">{query && `${index + 1}/${count}`}</span>
      {count > 1 && <>
        {action(t("chat.previousMatch"), IconChevronUp, () => move?.(-1))}
        {action(t("chat.nextMatch"), IconChevronDown, () => move?.(1))}
      </>}
      {query && earlier && action(t("chat.showEarlierMessages"), IconArrowUp, earlier, loading)}
      {query && later && action(t("chat.loadLaterMessages"), IconArrowDown, later, loading)}
      {action(t("common.close"), IconClose, close)}
    </div>
  );
}
