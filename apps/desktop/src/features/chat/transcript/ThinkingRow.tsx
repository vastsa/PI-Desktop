import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { IconChevronRight, IconSparkles } from "../../../components/icons";
import { Markdown } from "../../../components/Markdown";
import { messageThinking } from "../../../lib/assistant-turns";
import { resolveShowThinking } from "../../../lib/thinking-visibility";
import { useAppStore } from "../../../stores/app-store";
import { disclosureKey, useAutomaticDisclosure } from "./disclosure";
import { DisclosureCollapseRail, useMessageRevealRequest } from "./shared";
import { TextShimmer } from "./TextShimmer";
import { settledThinkingExcerpt } from "./thinking-excerpt";
import { useFittedThinkingExcerpt, useThinkingExcerpt } from "./use-thinking-excerpt";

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
  const riseRef = useRef<Animation | null>(null);
  const shownRef = useRef("");
  const revealRequest = useMessageRevealRequest(message.id);
  const disclosure = useAutomaticDisclosure(autoOpen, revealRequest, disclosureKey("thinking", message.id));
  const { open, toggle, collapse } = disclosure;
  const showThinking = useAppStore((state) => resolveShowThinking(state.settings));
  const text = messageThinking(message);
  const stream = useThinkingExcerpt(text, active);
  const candidate = useMemo(
    () => (active ? stream : showThinking ? settledThinkingExcerpt(text) : null),
    [active, showThinking, stream, text],
  );
  const excerpt = useFittedThinkingExcerpt(candidate, excerptRef);

  // The excerpt rises once, when it appears. Every delta arrives inside the
  // merge window, so a rise per commit would keep the row shimmering for as
  // long as the model streams; the moving text already reads as live.
  useLayoutEffect(() => {
    const appeared = excerpt !== "" && shownRef.current === "";
    shownRef.current = excerpt;
    if (!active || !appeared) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    riseRef.current?.cancel();
    riseRef.current = excerptRef.current?.animate([
      { opacity: 0.65, transform: "translateY(3px)" },
      { opacity: 1, transform: "translateY(0)" },
    ], { duration: 300, easing: "ease-out" }) ?? null;
  }, [active, excerpt]);
  useLayoutEffect(() => () => riseRef.current?.cancel(), []);

  const toggleRow = useCallback(() => {
    onUserInteraction?.();
    toggle();
  }, [onUserInteraction, toggle]);
  const collapseRow = useCallback(() => {
    onUserInteraction?.();
    collapse();
  }, [collapse, onUserInteraction]);
  // While the reasoning body is open the excerpt would only repeat the text on
  // screen, so the header hands its width back and keeps the row still: the
  // excerpt stays mounted, only unpainted, so the width fit and the caret stay
  // put across open and close.
  const expanded = open && showThinking;
  // The label carries the live cue: the shimmer runs while this row is the
  // reasoning the turn is still producing, and stops once the reasoning settles
  // or the row opens onto the full markdown.
  const heading = (
    <>
      <span className="tool-row-icon" aria-hidden><IconSparkles size={15} /></span>
      <span className="tool-row-name">
        <TextShimmer text={t("chat.thinking")} active={active && !expanded} />
      </span>
      {candidate ? (
        <bdi
          ref={excerptRef}
          className={`thinking-excerpt${expanded ? " is-unpainted" : ""}`}
          id={excerptId}
        >{excerpt}</bdi>
      ) : null}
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
          aria-describedby={excerpt && !expanded ? excerptId : undefined}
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
