import { WorktreeErrorCodes } from "@pi-desktop/shared";
import { useId, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconClose } from "../../../components/icons";
import { Button, OverlayBackdrop, TooltipButton, portalOverlay } from "../../../components/ui";
import { useModalDialog } from "../../../lib/use-modal-dialog";

export function ContextDialog({ title, subtitle, onClose, children, footer }: {
  title: string; subtitle?: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const heading = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useModalDialog(dialog, { onClose, initialFocusRef: close });
  return portalOverlay(<OverlayBackdrop className="overlay session-context-overlay" onClick={onClose}>
    <div ref={dialog} className="dialog session-context-dialog" role="dialog" aria-modal="true" aria-labelledby={heading}>
      <header><div>{subtitle && <p className="session-context-eyebrow">{subtitle}</p>}<h2 id={heading} dir="auto">{title}</h2></div>
        <TooltipButton ref={close} type="button" className="session-context-open" tooltip={t("common.close")} onClick={onClose}>
          <IconClose size={16} />
        </TooltipButton>
      </header>
      <div className="session-context-dialog-scroll">{children}</div>
      {footer && <footer>{footer}</footer>}
    </div>
  </OverlayBackdrop>);
}

export function ContextReadError({ onRetry, errorCode }: { onRetry: () => void; errorCode?: string }) {
  const { t } = useTranslation();
  const message = errorCode === WorktreeErrorCodes.SHALLOW_BOUNDARY ? t("chat.contextCard.shallowBoundary") : t("chat.contextCard.unavailable");
  return <div className="session-context-read-error"><p className="session-context-note" role="status">{message}</p>
    <Button type="button" variant="ghost" size="sm" onClick={onRetry}>{t("panel.review.retryHistory")}</Button></div>;
}
