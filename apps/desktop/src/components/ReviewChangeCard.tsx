import { useChatSessionCapability } from "../hooks/use-chat-session-capability";
import { memo, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ReviewChange,
  ReviewChangeStatus,
  UiMessage,
  ReviewContextLines,
  ReviewContextResult,
} from "@pi-desktop/shared";
import { api } from "../lib/api";
import { numberedReviewHunks } from "../lib/review-history";
import { useOpenPreviewTarget } from "../hooks/use-preview-target";
import { useSlotSessionId } from "../plugins/renderer-slots/use-slots";
import { isOutsideReviewPath, reviewChangeAbsolutePath } from "../lib/review-path";
import { reviewChangeFromMessage } from "../lib/workspace-review";
import { useAppStore } from "../stores/app-store";
import { useCopy } from "./Markdown";
import { ReviewDiffHunk } from "./ReviewDiffHunk";
import { cx } from "./ui";
import { IconCheck, IconChevronRight, IconCopy, IconSnapshot } from "./icons";

/* Git-status letters carry the status without relying on color alone; the
   localized word stays in the row's accessible name. */
const STATUS_MARKS: Record<ReviewChangeStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
};

export function reviewDiffText(change: Pick<ReviewChange, "hunks">): string {
  return change.hunks
    .map((hunk) =>
      [
        hunk.header,
        ...hunk.lines.map((line) =>
          `${line.type === "add" ? "+" : line.type === "del" ? "-" : " "}${line.text}`,
        ),
      ].join("\n"),
    )
    .join("\n");
}

export function ReviewChangeDetails({ message, compact = false, contextLines = 3, sessionId, onChanged, numbered = false, actions = true, highlightCode = false }: {
  message: UiMessage; compact?: boolean; contextLines?: ReviewContextLines;
  sessionId?: string; onChanged?: () => void; numbered?: boolean; actions?: boolean; highlightCode?: boolean;
}) {
  const { t } = useTranslation();
  const change = reviewChangeFromMessage(message);
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const rollback = useAppStore((state) => state.rollbackWorkspaceChange);
  const { copied, copy } = useCopy();
  const [rollingBack, setRollingBack] = useState(false);

  const [expanded, setExpanded] = useState<{ key: string; result?: ReviewContextResult; error?: boolean } | null>(null);
  const contextKey = `${sessionId}:${change?.snapshotId}:${contextLines}`;
  useEffect(() => {
    if (!sessionId || !change) return;
    let active = true;
    api.workspaceReviewContext({ sessionId, snapshotId: change.snapshotId, context: contextLines })
      .then(result => { if (active) setExpanded({ key: contextKey, result }); })
      .catch(() => { if (active) setExpanded({ key: contextKey, error: true }); });
    return () => { active = false; };
  }, [sessionId, change?.snapshotId, contextLines, contextKey]);
  if (!change) return null;
  const contextResult = expanded?.key === contextKey ? expanded : null;
  const pending = !!sessionId && !contextResult;
  const unavailable = contextResult?.result?.unavailable;
  const displayChange = contextResult?.result && !unavailable
    ? { ...change, hunks: contextResult.result.hunks, truncated: false } : change;
  const hunks = numberedReviewHunks(displayChange.hunks);
  const diffText = reviewDiffText(displayChange);

  const runRollback = async () => {
    if (!localToolsAllowed || !change.reversible || change.state === "rolledBack" || rollingBack) return;
    setRollingBack(true);
    // A conflict or an unavailable snapshot is already reported through the
    // store's toast; this card owns the rollback action only.
    const result = await rollback(message.id, change.snapshotId);
    if (result?.status === "rolledBack" || result?.status === "alreadyRolledBack") onChanged?.();
    setRollingBack(false);
  };

  return (
    <div className="review-change-card-body-content">
      {pending && <div className="review-change-note" role="status">{t("panel.review.loadingHistory")}</div>}
      {contextResult?.error && <div className="review-change-note" role="alert">{t("panel.review.contextError")}</div>}
      {unavailable && (contextLines !== 3 || change.truncated) && <div className="review-change-note" role="status">{t(`panel.review.contextUnavailable.${unavailable}`)}</div>}
      {change.binary ? (
        <div className="review-change-note">{t("panel.review.binary")}</div>
      ) : displayChange.truncated ? (
        <div className="review-change-note">{t("panel.review.tooLarge")}</div>
      ) : displayChange.hunks.length > 0 ? (
        <div className="review-change-diff">
          {hunks.map((hunk, hunkIndex) => (
            <ReviewDiffHunk key={`${hunk.header}-${hunkIndex}`} hunk={hunk} numbered={numbered}
              syntaxPath={highlightCode ? change.path : undefined} />
          ))}
        </div>
      ) : (
        <div className="review-change-note">{t("panel.review.noLineDetails")}</div>
      )}

      {actions && <div className={cx("review-change-card-actions", compact && "is-compact")}>
        {change.state === "rolledBack" ? (
          <span className="review-change-state is-rolled-back">
            <IconCheck size={13} />
            {t("panel.review.rolledBack")}
          </span>
        ) : change.reversible && localToolsAllowed ? (
          <button
            type="button"
            className="review-change-rollback"
            onClick={() => void runRollback()}
            disabled={rollingBack}
          >
            <IconSnapshot size={13} />
            {rollingBack
              ? t("panel.review.rollingBack")
              : t("panel.review.rollback")}
          </button>
        ) : (
          <span className="review-change-rollback-note">
            {t("panel.review.rollbackUnavailable")}
          </span>
        )}
        <button
          type="button"
          className={cx("review-change-copy", copied && "copied")}
          onClick={() => copy(diffText)}
          disabled={!diffText}
          title={t("chat.copy")}
        >
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
          {copied ? t("chat.copied") : t("chat.copy")}
        </button>
      </div>}
    </div>
  );
}

export const ReviewChangeCard = memo(function ReviewChangeCard({
  message,
  compact = false,
  asToolRow = false,
  openRequest,
}: {
  message: UiMessage;
  compact?: boolean;
  /** The card is the tool-level row: one file header and its diff body. */
  asToolRow?: boolean;
  /** Each new value expands the diff once; the user can collapse it again. */
  openRequest?: number;
}) {
  const { t } = useTranslation();
  const change = reviewChangeFromMessage(message);
  const detailsId = useId();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (openRequest !== undefined) setOpen(true);
  }, [openRequest]);

  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const openTarget = useOpenPreviewTarget();
  const slotSessionId = useSlotSessionId();
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  if (!change) return null;

  const absolutePath = reviewChangeAbsolutePath(change);
  const outside = isOutsideReviewPath(change);
  const openRecordedFile = (event: { stopPropagation(): void }) => {
    event.stopPropagation();
    if (!localToolsAllowed) return;
    if (outside) {
      // Recorded outside the workspace: the host opens the recorded file with
      // the system default application; no internal file view (ADR 0341).
      const sessionId = slotSessionId || activeSessionId;
      if (!sessionId) return;
      void api
        .workspaceReviewOpenFile({ sessionId, snapshotId: change.snapshotId, action: "external" })
        .catch(() => useAppStore.getState().showToast(t("panel.review.openError"), { variant: "error" }));
      return;
    }
    openTarget({ kind: "file", path: absolutePath });
  };
  const statusLabel = t(`panel.review.status.${change.status}`);
  const baseLabel = t(open ? "chat.reviewChangeHide" : "chat.reviewChangeShow", {
    status: statusLabel,
    path: absolutePath,
    additions: change.additions,
    deletions: change.deletions,
  });
  // The collapsed row shows a rolled-back change struck through, so the state
  // has to reach the accessible name too.
  const accessibleLabel =
    change.state === "rolledBack"
      ? `${baseLabel} · ${t("panel.review.rolledBack")}`
      : baseLabel;

  return (
    <section
      className={cx(
        "review-change-card",
        compact && "is-compact",
        asToolRow && "is-tool-row",
        open && "open",
      )}
      data-state={change.state}
      data-status={change.status}
      data-message-id={asToolRow ? message.id : undefined}
      data-snapshot-id={change.snapshotId}
    >
      <button
        type="button"
        className="review-change-card-header"
        aria-expanded={open}
        aria-controls={detailsId}
        aria-label={accessibleLabel}
        title={accessibleLabel}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="review-change-card-caret" aria-hidden>
          <IconChevronRight size={11} />
        </span>
        <span
          className={cx("review-change-card-mark", `is-${change.status}`)}
          aria-hidden
        >
          {STATUS_MARKS[change.status]}
        </span>
        <span
          className="review-change-card-path"
          data-outside-path={outside || undefined}
          role="link"
          tabIndex={localToolsAllowed ? 0 : undefined}
          title={absolutePath}
          onClick={openRecordedFile}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            openRecordedFile(event);
          }}
        >
          {absolutePath}
        </span>
        <span
          className="review-change-card-counts diff-counts"
          aria-label={t("chat.reviewChangeCounts", change)}
        >
          {change.additions > 0 && (
            <span className="diff-count-add">+{change.additions}</span>
          )}
          {change.deletions > 0 && (
            <span className="diff-count-del">−{change.deletions}</span>
          )}
        </span>
      </button>
      {open ? (
        <div className="review-change-card-body" id={detailsId}>
          <ReviewChangeDetails message={message} compact={compact} />
        </div>
      ) : null}
    </section>
  );
});
