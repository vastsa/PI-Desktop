import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UpdateState } from "@pi-desktop/shared";
import { api } from "../lib/api";
import { useUpdateState } from "../hooks/use-update-state";
import { Button, TooltipButton } from "./ui";
import { IconClose, IconCloudDown, IconExternal } from "./icons";

const shownManualReminderVersions = new Set<string>();

/**
 * Ambient update notice in the main pane's top safe area. Appears when an
 * update is ready to install (in-app mode) or newly detected (manual mode);
 * silent otherwise. The Settings → Info tab owns explicit checks and status.
 * When Main attaches localized release notes, they appear under the status
 * message as a compact "What's new" list (D164).
 */
export function UpdateBanner() {
  const { t } = useTranslation();
  const update = useUpdateState();
  const manualReminderVersion =
    update?.status === "available" &&
    update.mode === "manual" &&
    update.manualReminder === true
      ? update.availableVersion
      : undefined;
  const [presentedManualReminder, setPresentedManualReminder] = useState<
    string | null
  >(() =>
    manualReminderVersion && shownManualReminderVersions.has(manualReminderVersion)
      ? manualReminderVersion
      : null,
  );
  useEffect(() => {
    if (!manualReminderVersion) return;
    if (shownManualReminderVersions.has(manualReminderVersion)) {
      setPresentedManualReminder(manualReminderVersion);
      return;
    }
    shownManualReminderVersions.add(manualReminderVersion);
  }, [manualReminderVersion]);
  const [dismissedState, setDismissedState] = useState<string | null>(null);
  const hostDismissed = update?.dismissed === true;
  const [prevHostDismissed, setPrevHostDismissed] = useState(hostDismissed);
  if (prevHostDismissed !== hostDismissed) {
    setPrevHostDismissed(hostDismissed);
    // Main cleared the dismissal (explicit check/download, #2725): drop the
    // local close so the banner can re-surface for the same version/status.
    if (!hostDismissed) setDismissedState(null);
  }

  const noticeRef = useRef<HTMLDivElement>(null);
  const stateKey = update?.availableVersion
    ? `${update.availableVersion}:${update.status}`
    : null;
  const suppressed =
    !update?.availableVersion ||
    stateKey === dismissedState ||
    update.dismissed === true;
  const visible =
    !suppressed &&
    (update.status === "downloaded" ||
      update.status === "downloading" ||
      (update.status === "available" &&
        update.mode === "manual" &&
        update.manualReminder === true &&
        presentedManualReminder !== update.availableVersion));
  const message = visible && update ? bannerMessage(update, t) : "";
  const progress = visible && update ? Math.max(0, Math.min(100, update.progressPercent ?? 0)) : 0;
  const notes = visible && update ? update.releaseNotes?.trim() || null : null;

  // Publish banner height onto `.main-pane` so SessionContextCard clears it cleanly.
  useLayoutEffect(() => {
    const el = noticeRef.current;
    const host = el?.closest<HTMLElement>(".main-pane");
    if (!visible || !el || !host) return;
    const updateOffset = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      host.style.setProperty("--update-banner-offset", h > 0 ? `${h + 8}px` : "0px");
    };
    updateOffset();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateOffset) : null;
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      host.style.removeProperty("--update-banner-offset");
    };
  }, [visible, message, notes]);

  if (!visible || !update || !stateKey) return null;

  return (
    <div
      ref={noticeRef}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="update-notice"
      data-update-status={update.status}
    >
      <div className="update-notice-icon" aria-hidden="true">
        <IconCloudDown className="size-4" />
      </div>

      <div className="update-notice-body">
        <div className="update-notice-title">{t("updates.title")}</div>
        <div className="update-notice-message">{message}</div>

        {notes ? (
          <div className="update-notice-notes">
            <div className="update-notice-notes-label">{t("updates.whatsNew")}</div>
            <pre className="update-notice-notes-body">{notes}</pre>
          </div>
        ) : null}

        {update.status === "downloading" && (
          <div
            className="update-notice-progress"
            role="progressbar"
            aria-label={message}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress)}
          >
            <span style={{ width: `${progress}%` }} />
          </div>
        )}

        <div className="update-notice-actions">
          {update.status === "downloaded" && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => void api.updatesInstall().catch(() => undefined)}
            >
              {t("updates.restart")}
            </Button>
          )}
          {update.status === "available" && update.mode === "manual" && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                void api.updatesOpenReleases().catch(() => undefined)
              }
            >
              <IconExternal className="size-3.5" />
              {t("updates.viewRelease")}
            </Button>
          )}
        </div>
      </div>

      <TooltipButton
        type="button"
        tooltip={t("updates.dismiss")}
        ariaLabel={t("updates.dismiss")}
        className="update-notice-dismiss"
        onClick={() => {
          setDismissedState(stateKey);
          void api.updatesDismiss().catch(() => undefined);
        }}
      >
        <IconClose className="size-3.5" />
      </TooltipButton>
    </div>
  );
}

function bannerMessage(
  update: UpdateState,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (update.status === "downloading") {
    return t("updates.downloading", { percent: update.progressPercent ?? 0 });
  }
  if (update.status === "downloaded") {
    return t("updates.downloaded", { version: update.availableVersion });
  }
  return t("updates.available", { version: update.availableVersion });
}
