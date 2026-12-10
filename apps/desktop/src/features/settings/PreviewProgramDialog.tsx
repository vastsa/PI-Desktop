import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useBlockingOverlay } from "../../lib/blocking-overlay";
import { Button, OverlayBackdrop, TooltipButton } from "../../components/ui";
import { IconCircleAlert, IconClose, IconSparkles } from "../../components/icons";

/**
 * Consent dialog for the preview program (#2846).
 *
 * Joining is the direction that needs a deliberate decision: beta builds arrive
 * earlier, but they upgrade and migrate the same local data the stable release
 * uses, and that move cannot be undone by going back to the previous version.
 * Leaving only stops future betas, so its dialog explains the consequence
 * without a risk statement.
 */
export function PreviewProgramDialog({
  mode,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  mode: "join" | "leave";
  busy: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const joining = mode === "join";

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    requestAnimationFrame(() => dialogRef.current?.focus());

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busyRef.current) onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        "button:not([disabled])",
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus?.();
    };
  }, [onClose]);

  return (
    <OverlayBackdrop
      className="overlay project-instructions-dialog-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busyRef.current) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="dialog project-instructions-dialog preview-program-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="preview-program-dialog-title"
        aria-describedby="preview-program-dialog-body"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="project-instructions-dialog-head">
          <h2
            id="preview-program-dialog-title"
            className="project-instructions-dialog-title"
          >
            <IconSparkles size={17} aria-hidden />
            {joining
              ? t("updates.programJoinTitle")
              : t("updates.programLeaveTitle")}
          </h2>
          <TooltipButton
            type="button"
            className="project-instructions-dialog-close"
            tooltip={t("updates.programCancel")}
            ariaLabel={t("updates.programCancel")}
            disabled={busy}
            onClick={onClose}
          >
            <IconClose size={16} />
          </TooltipButton>
        </div>
        <div id="preview-program-dialog-body" className="preview-program-dialog-body">
          {joining ? (
            <>
              <p className="project-memory-dialog-description">
                {t("updates.programJoinLead")}
              </p>
              <p className="preview-program-dialog-risk">
                <IconCircleAlert size={14} aria-hidden />
                <span>{t("updates.programJoinRisk")}</span>
              </p>
              <p className="project-memory-dialog-hint">
                {t("updates.programJoinQuestion")}
              </p>
            </>
          ) : (
            <p className="project-memory-dialog-description">
              {t("updates.programLeaveBody")}
            </p>
          )}
          {error ? (
            <p className="project-delete-dialog-running" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="project-instructions-dialog-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t("updates.programCancel")}
          </Button>
          <Button
            type="button"
            variant={joining ? "primary" : "secondary"}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy
              ? t("updates.programSaving")
              : joining
                ? t("updates.programJoinConfirm")
                : t("updates.programLeaveConfirm")}
          </Button>
        </div>
      </div>
    </OverlayBackdrop>
  );
}
