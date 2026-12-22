/**
 * Declarative Business Confirmation Card (`requestConfirmation` & 256-revision
 * suspected-loop soft guard, D6).
 *
 * Strictly separate from system permission approvals and Plan approval:
 * - Renders Expert identity, title, Markdown/text summary, optional file preview
 *   link, optional note textarea, and stable `actionId` buttons.
 * - `status === "interrupted"` (after app restart) renders grayed out and
 *   non-clickable so stale confirmations never trigger actions.
 */
import { useState } from "react";
import type { TFunction } from "i18next";
import {
  EXPERT_REVISION_LOOP_GUARD_THRESHOLD,
  type ExpertConfirmationRequest,
} from "@pi-desktop/shared";
import { Badge, Button, Panel, Textarea } from "../../components/ui";
import { IconFileText } from "../../components/icons";
import { useAppStore } from "../../stores/app-store";
import { preferredFileWorkPanelTab } from "../../lib/work-panel-tabs";
import { expertsApi } from "./experts-api";
import { useExpertsStore } from "./experts-store";

const HOST_LOOP_GUARD_TITLE_RE = /^Suspected revision loop \((\d+)\s+revisions?\)$/;
const HOST_LOOP_GUARD_SUMMARY_RE = /\bhas requested \*\*(\d+)\*\* consecutive revisions?\b/;

export function loopGuardRevisionCount(
  confirmation: Pick<ExpertConfirmationRequest, "title" | "summary"> & {
    revisionCount?: number;
  },
): number {
  if (
    typeof confirmation.revisionCount === "number" &&
    Number.isSafeInteger(confirmation.revisionCount) &&
    confirmation.revisionCount > 0
  ) {
    return confirmation.revisionCount;
  }
  const match =
    HOST_LOOP_GUARD_TITLE_RE.exec(confirmation.title.trim()) ??
    HOST_LOOP_GUARD_SUMMARY_RE.exec(confirmation.summary);
  const parsed = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : EXPERT_REVISION_LOOP_GUARD_THRESHOLD;
}

export function ExpertConfirmationCard({
  t,
  confirmation,
}: {
  t: TFunction;
  confirmation: ExpertConfirmationRequest;
}) {
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const isPending = confirmation.status === "pending";
  const isInterrupted = confirmation.status === "interrupted";
  const isLoopGuard = confirmation.kind === "revision_loop_guard";
  const allowNote = confirmation.actions.some((a) => a.allowNote === true);

  const expertName = confirmation.expertLabel || confirmation.expertId;
  const expertVersion = confirmation.expertVersion?.trim();
  const badgeLabel = isLoopGuard
    ? t("experts.loopGuardBadge")
    : expertVersion
      ? `${expertName} v${expertVersion}`
      : expertName;
  const displayTitle = isLoopGuard ? t("experts.loopGuardTitle") : confirmation.title;
  const displaySummary = isLoopGuard
    ? t("experts.loopGuardSummary", {
        checkId: confirmation.checkId,
        count: loopGuardRevisionCount(confirmation),
      })
    : confirmation.summary;

  const actionLabel = (action: ExpertConfirmationRequest["actions"][number]) => {
    if (!isLoopGuard) return action.label;
    if (action.id === "continue") return t("experts.loopGuardContinue");
    if (action.id === "stop") return t("experts.loopGuardStop");
    return action.label;
  };

  const handleAction = async (actionId: string) => {
    if (!isPending || submitting) return;
    setSubmitting(true);
    try {
      await expertsApi.resolveConfirmation({
        confirmationId: confirmation.confirmationId,
        sessionId: confirmation.sessionId,
        actionId,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      useExpertsStore
        .getState()
        .markConfirmationResolved(
          confirmation.sessionId,
          confirmation.confirmationId,
          "resolved",
          actionId,
          note.trim() || undefined,
        );
    } catch (error) {
      useAppStore
        .getState()
        .showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setSubmitting(false);
    }
  };

  const openPreview = () => {
    if (!confirmation.previewFilePath) return;
    const { openWorkPanelTabForSession, pluginViews } = useAppStore.getState();
    openWorkPanelTabForSession(
      confirmation.sessionId,
      preferredFileWorkPanelTab(confirmation.previewFilePath, pluginViews),
    );
  };

  const dismissInterrupted = () => {
    useExpertsStore
      .getState()
      .dismissInterruptedConfirmation(confirmation.sessionId, confirmation.confirmationId);
  };

  return (
    <div
      role="region"
      aria-label={displayTitle}
      data-testid="expert-confirmation-card"
      data-status={confirmation.status}
      data-kind={confirmation.kind}
    >
      <Panel
        className={`flex flex-col gap-2 px-3 py-2.5 text-sm${isInterrupted ? " opacity-60" : ""}`}
      >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium">
          <Badge tone={isLoopGuard ? "warning" : "neutral"}>{badgeLabel}</Badge>
          <span>{displayTitle}</span>
        </div>
        {isInterrupted ? (
          <div className="flex items-center gap-2">
            <Badge tone="neutral">{t("experts.confirmationInterrupted")}</Badge>
            <Button
              variant="ghost"
              size="sm"
              data-testid="expert-confirmation-dismiss"
              onClick={dismissInterrupted}
            >
              {t("experts.dismissInterrupted")}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="whitespace-pre-wrap text-xs opacity-90">{displaySummary}</div>

      {confirmation.previewFilePath ? (
        <div>
          <Button variant="ghost" size="sm" onClick={openPreview}>
            <IconFileText size={13} aria-hidden="true" />
            <span>{confirmation.previewFilePath}</span>
          </Button>
        </div>
      ) : null}

      {isPending && allowNote ? (
        <Textarea
          rows={2}
          value={note}
          disabled={submitting}
          placeholder={t("experts.confirmationNotePlaceholder")}
          aria-label={t("experts.confirmationNotePlaceholder")}
          onChange={(event) => setNote(event.target.value)}
        />
      ) : null}

      {isPending ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {confirmation.actions.map((action) => (
            <Button
              key={action.id}
              variant={action.variant === "primary" ? "primary" : "secondary"}
              style={action.variant === "danger" ? { color: "var(--danger)" } : undefined}
              size="sm"
              disabled={submitting}
              data-action-id={action.id}
              onClick={() => void handleAction(action.id)}
            >
              {actionLabel(action)}
            </Button>
          ))}
        </div>
      ) : null}
      </Panel>
    </div>
  );
}
