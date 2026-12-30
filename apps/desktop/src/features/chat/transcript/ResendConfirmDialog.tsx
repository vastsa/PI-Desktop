import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { portalToBody } from "../../../lib/portal-visibility";
import { Button, OverlayBackdrop } from "../../../components/ui";

/**
 * Confirmation before any action that truncates the current answer tail.
 * Regenerate, edit-and-resend and the error banner's retry all discard the
 * current answer, the messages after it and this session's file copies
 * (session artifacts); nothing keeps a copy of them, so the confirm step names
 * that loss before the host rewrite. The rewrite only touches the transcript
 * and session artifacts, so the dialog also says workspace files are not
 * reverted and stay as they are now.
 */
function ResendConfirmSurface({
  busy = false,
  onConfirm,
  onCancel,
}: {
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useBlockingOverlay();

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const frame = window.requestAnimationFrame(() => cancelRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onCancel();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = dialogRef.current?.querySelectorAll<HTMLButtonElement>(
        "button:not([disabled])",
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const activeIndex = Array.from(focusable).indexOf(
        document.activeElement as HTMLButtonElement,
      );
      if (event.shiftKey && activeIndex <= 0) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (activeIndex === -1 || activeIndex === focusable.length - 1)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [busy, onCancel]);

  return portalToBody(
    <OverlayBackdrop
      className="overlay lifecycle-confirmation-overlay"
      role="presentation"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="dialog lifecycle-confirmation-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="lifecycle-confirmation-heading">
          <h2 id={titleId}>{t("chat.resendConfirmTitle")}</h2>
          <p id={descriptionId}>{t("chat.resendConfirmBody")}</p>
        </div>
        <div className="lifecycle-confirmation-actions">
          <Button
            ref={cancelRef}
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={onCancel}
          >
            {t("common.cancel")}
          </Button>
          <Button type="button" variant="primary" disabled={busy} onClick={onConfirm}>
            {t("chat.resendConfirmAction")}
          </Button>
        </div>
      </div>
    </OverlayBackdrop>,
  );
}

export function ResendConfirmDialog({
  open,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (!open) return null;
  return <ResendConfirmSurface busy={busy} onConfirm={onConfirm} onCancel={onCancel} />;
}
