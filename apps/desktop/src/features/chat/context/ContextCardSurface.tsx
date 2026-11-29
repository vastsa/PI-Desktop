import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { IconBranch, IconClose } from "../../../components/icons";
import { Panel, TooltipButton } from "../../../components/ui";

function BranchBadge({ branch, onOpen }: { branch?: string; onOpen: () => void }) {
  const { t } = useTranslation();
  if (!branch) return null;
  return (
    <TooltipButton type="button" className="session-context-branch" tooltip={t("chat.contextCard.history")}
      ariaLabel={`${t("chat.contextCard.history")}: ${branch}`} onClick={onOpen}>
      <IconBranch size={12} />
      <span dir="auto">{branch}</span>
    </TooltipButton>
  );
}

/** Outside clicks, focus changes and Escape do not dismiss this card. */
export function ContextCardSurface({ id, trigger, focusOnOpen, hidden = false, onClose, branch, onBranch, children }: {
  id: string;
  trigger: RefObject<HTMLButtonElement | null>;
  focusOnOpen: boolean;
  hidden?: boolean;
  onClose: (restoreFocus: boolean) => void;
  branch?: string;
  onBranch: () => void;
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
            <BranchBadge branch={branch} onOpen={onBranch} />
          </div>
          <TooltipButton type="button" className="session-context-open" tooltip={t("common.close")}
            onClick={() => onClose(true)}>
            <IconClose size={15} />
          </TooltipButton>
        </header>
        <div className="session-context-body">{children}</div>
      </Panel>
    </div>
  );
}
