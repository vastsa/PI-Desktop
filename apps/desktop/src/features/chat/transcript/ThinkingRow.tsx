import { memo, useCallback, useId, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { IconChevronRight, IconSparkles } from "../../../components/icons";
import { Markdown } from "../../../components/Markdown";
import { messageThinking } from "../../../lib/assistant-turns";
import { resolveShowThinking } from "../../../lib/thinking-visibility";
import { useAppStore } from "../../../stores/app-store";
import { disclosureKey, useAutomaticDisclosure } from "./disclosure";
import { DisclosureCollapseRail, useMessageRevealRequest } from "./shared";
import { settledThinkingExcerpt, useThinkingExcerpt } from "./use-thinking-excerpt";

export const ThinkingRow = memo(function ThinkingRow({
  message,
  active,
  autoOpen = false,
  onUserInteraction,
}: {
  message: UiMessage;
  active: boolean;
  autoOpen?: boolean;
  onUserInteraction?: () => void;
}) {
  const { t } = useTranslation();
  const detailsId = useId();
  const excerptId = useId();
  const excerptRef = useRef<HTMLElement>(null);
  const revealRequest = useMessageRevealRequest(message.id);
  const disclosure = useAutomaticDisclosure(autoOpen, revealRequest, disclosureKey("thinking", message.id));
  const { open, toggle, collapse } = disclosure;
  const showThinking = useAppStore((state) => resolveShowThinking(state.settings));
  const text = messageThinking(message);
  const commit = useThinkingExcerpt(text, active);
  const excerpt = active ? commit?.text : showThinking ? settledThinkingExcerpt(text) : undefined;

  // Animate the committed excerpt once. Changing the disclosure or preference
  // does not create a commit, and settling cancels the current animation.
  useLayoutEffect(() => {
    if (!active || !commit?.text || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const animation = excerptRef.current?.animate([
      { opacity: 0.65, transform: "translateY(3px)" },
      { opacity: 1, transform: "translateY(0)" },
    ], { duration: 300, easing: "ease-out" });
    return () => animation?.cancel();
  }, [active, commit]);

  const toggleRow = useCallback(() => {
    onUserInteraction?.();
    toggle();
  }, [onUserInteraction, toggle]);
  const collapseRow = useCallback(() => {
    onUserInteraction?.();
    collapse();
  }, [collapse, onUserInteraction]);
  const heading = (
    <>
      <span className="tool-row-icon" aria-hidden><IconSparkles size={15} /></span>
      <span className="tool-row-name">{t("chat.thinking")}</span>
      {excerpt ? <bdi ref={excerptRef} className="thinking-excerpt" id={excerptId}>{excerpt}</bdi> : null}
    </>
  );

  return (
    <div className={`tool-row thinking${open && showThinking ? " open" : ""}`} hidden={!showThinking && !active}>
      {showThinking ? (
        <button
          type="button"
          ref={disclosure.titleRef}
          className="tool-row-header"
          aria-expanded={open}
          aria-controls={detailsId}
          aria-describedby={excerpt ? excerptId : undefined}
          aria-label={t(open ? "chat.thinkingHide" : "chat.thinkingShow")}
          onClick={toggleRow}
        >
          {heading}
          <span className="tool-row-caret" aria-hidden><IconChevronRight size={12} /></span>
        </button>
      ) : active ? (
        <div className="thinking-compact" role="status">{heading}</div>
      ) : null}
      {open ? (
        <div className="tool-row-body" hidden={!showThinking} id={detailsId} ref={disclosure.bodyRef} {...disclosure.bodyEvents}>
          <DisclosureCollapseRail label={t("chat.thinkingHide")} onCollapse={collapseRow} />
          <div className="prose-chat thinking-prose">
            <Markdown source={text} renderDiagrams={false} />
          </div>
        </div>
      ) : null}
    </div>
  );
});
