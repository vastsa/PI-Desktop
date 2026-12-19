import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button, OverlayBackdrop } from "../../components/ui";
import { portalToBody } from "../../lib/portal-visibility";
import { useModalDialog } from "../../lib/use-modal-dialog";

export function DiscardModeDraftDialog({ onCancel, onDiscard }: {
  onCancel: () => void;
  onDiscard: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useModalDialog(dialog, { onClose: onCancel, initialFocusRef: cancel });

  return portalToBody(
    <OverlayBackdrop className="overlay" role="presentation" onClick={(event) => {
      if (event.target === event.currentTarget) onCancel();
    }}>
      <div ref={dialog} className="dialog lifecycle-confirmation-dialog" role="alertdialog"
        aria-modal="true" aria-labelledby={titleId} data-testid="mode-discard-dialog">
        <div className="lifecycle-confirmation-heading">
          <h2 id={titleId}>{t("modes.settings.discardConfirm")}</h2>
        </div>
        <div className="lifecycle-confirmation-actions">
          <Button ref={cancel} type="button" variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
          <Button type="button" variant="primary" onClick={onDiscard}>{t("modes.settings.discardChanges")}</Button>
        </div>
      </div>
    </OverlayBackdrop>,
  );
}
