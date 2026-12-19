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
import type { ExpertConfirmationRequest } from "@pi-desktop/shared";
import { Badge, Button, Panel, Textarea } from "../../components/ui";
import { IconFileText } from "../../components/icons";
import { useAppStore } from "../../stores/app-store";
import { preferredFileWorkPanelTab } from "../../lib/work-panel-tabs";
import { expertsApi } from "./experts-api";
import { useExpertsStore } from "./experts-store";

export function ExpertConfirmationCard({
  t,
  confirmation,
}: {
  t: TFunction;
  confirmation: ExpertConfirmationRequest;
}) {
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const showToast = useAppStore((s) => s.showToast);
  const pluginViews = useAppStore((s) => s.pluginViews);
  const openWorkPanelTabForSession = useAppStore((s) => s.openWorkPanelTabForSession);
  const markConfirmationResolved = useExpertsStore((s) => s.markConfirmationResolved);

  const isPending = confirmation.status === "pending";
  const isInterrupted = confirmation.status === "interrupted";
  const allowNote = confirmation.actions.some((a) => a.allowNote === true);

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
      markConfirmationResolved(
        confirmation.sessionId,
        confirmation.confirmationId,
        "resolved",
        actionId,
        note.trim() || undefined,
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setSubmitting(false);
    }
  };

  const openPreview = () => {
    if (!confirmation.previewFilePath) return;
    openWorkPanelTabForSession(
      confirmation.sessionId,
      preferredFileWorkPanelTab(confirmation.previewFilePath, pluginViews),
    );
  };

  return (
    <div
      role="region"
      aria-label={confirmation.title}
      data-testid="expert-confirmation-card"
      data-status={confirmation.status}
      data-kind={confirmation.kind}
    >
      <Panel
        className={`flex flex-col gap-2 px-3 py-2.5 text-sm${isInterrupted ? " opacity-60" : ""}`}
      >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium">
          <Badge tone={confirmation.kind === "revision_loop_guard" ? "warning" : "neutral"}>
            {confirmation.kind === "revision_loop_guard"
              ? t("experts.loopGuardBadge")
              : `${confirmation.expertLabel || confirmation.expertId} v${confirmation.expertVersion}`}
          </Badge>
          <span>{confirmation.title}</span>
        </div>
        {isInterrupted ? (
          <Badge tone="neutral">{t("experts.confirmationInterrupted")}</Badge>
        ) : null}
      </div>

      <div className="whitespace-pre-wrap text-xs opacity-90">{confirmation.summary}</div>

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
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
      </Panel>
    </div>
  );
}
