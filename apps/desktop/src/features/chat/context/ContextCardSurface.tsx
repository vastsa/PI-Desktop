import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { IconBranch, IconChevronUp } from "../../../components/icons";
import { Panel, TooltipButton } from "../../../components/ui";

/** Outside clicks, focus changes and Escape do not dismiss this card. */
export function ContextCardSurface({ id, trigger, focusOnOpen, hidden = false, onClose, branch, children }: {
  id: string;
  trigger: RefObject<HTMLButtonElement | null>;
  focusOnOpen: boolean;
  hidden?: boolean;
  onClose: (restoreFocus: boolean) => void;
  branch?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (focusOnOpen && (document.activeElement === trigger.current || document.activeElement === document.body)) {
      panel.current?.focus({ preventScroll: true });
    }
  }, [focusOnOpen, trigger]);

  return (
    <div ref={panel} id={id} className={`session-context-surface${hidden ? " session-context-hidden" : ""}`} hidden={hidden} aria-hidden={hidden || undefined} role="dialog" aria-labelledby={`${id}-title`} tabIndex={-1}>
      <Panel className="session-context-card">
        <header className="session-context-heading">
          <div>
            <h2 id={`${id}-title`}>{t("chat.contextCard.title")}</h2>
            {branch ? <p className="session-context-branch" title={`${t("chat.contextCard.branch")}: ${branch}`}>
              <IconBranch size={12} aria-hidden />
              <span dir="auto">{branch}</span>
            </p> : null}
          </div>
          {/* The header toggle reopens it, so the card folds away rather than closing. */}
          <TooltipButton type="button" className="session-context-open" tooltip={t("chat.contextCard.collapse")}
            onClick={() => onClose(true)}>
            <IconChevronUp size={15} />
          </TooltipButton>
        </header>
        <div className="session-context-body">{children}</div>
      </Panel>
    </div>
  );
}
