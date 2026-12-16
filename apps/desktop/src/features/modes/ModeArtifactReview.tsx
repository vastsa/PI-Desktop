import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MODE_REJECTION_FEEDBACK_MAX_BYTES, type ModeArtifactVersion, type ModeRun } from "@pi-desktop/shared";
import { Button, Field, Textarea } from "../../components/ui";
import { modesApi } from "./modes-api";

type Approval = Extract<NonNullable<ModeRun["workflowDecision"]>, { kind: "approval" }>;

/** Keyed by session, run and immutable artifact identity in the decision tray. */
export function ModeArtifactReview({ run, approval, busy, onApprove, onReject }: {
  run: ModeRun;
  approval: Approval;
  busy: boolean;
  onApprove: () => void;
  onReject: (feedback?: string) => void;
}) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const [artifact, setArtifact] = useState<ModeArtifactVersion>();
  const [failed, setFailed] = useState(false);
  const [feedback, setFeedback] = useState("");
  const feedbackBytes = new TextEncoder().encode(feedback).byteLength;
  const feedbackTooLong = feedbackBytes > MODE_REJECTION_FEEDBACK_MAX_BYTES;
  const { artifactId, artifactRevision } = approval;
  const { sessionId, id: runId, activeTurnId } = run;
  useEffect(() => {
    let cancelled = false;
    void modesApi.reviewArtifact({ sessionId, runId, artifactRevision }).then(({ artifact: result }) => {
      if (cancelled) return;
      if (result.artifactId !== artifactId || result.revision !== artifactRevision || typeof result.content !== "string") {
        setFailed(true);
      } else {
        setArtifact(result);
      }
    }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [attempt, sessionId, runId, artifactId, artifactRevision]);

  return <div className="mode-artifact-review">
    {artifact ? <pre className="mode-artifact-content" tabIndex={0} aria-label={t("modes.run.reviewArtifact", { revision: artifactRevision })}>{artifact.content}</pre>
      : failed ? <div className="mode-review-error">
        <span role="alert">{t("modes.run.artifactUnavailable")}</span>
        <Button size="sm" disabled={busy} onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>{t("updates.retry")}</Button>
      </div> : <span role="status">{t("modes.run.artifactLoading")}</span>}
    <Field label={t("modes.run.rejectionFeedback", { used: feedbackBytes, max: MODE_REJECTION_FEEDBACK_MAX_BYTES })}>
      <Textarea rows={1} value={feedback} disabled={busy} aria-invalid={feedbackTooLong}
        onChange={(event) => setFeedback(event.target.value)} />
    </Field>
    <div className="mode-artifact-review-actions">
      <Button size="sm" disabled={busy || Boolean(activeTurnId) || feedbackTooLong} onClick={() => onReject(feedback.trim() || undefined)}>
        {t("modes.run.reject")}
      </Button>
      <Button size="sm" variant="primary" disabled={busy || Boolean(activeTurnId) || !artifact} onClick={onApprove}>
        {t("modes.run.approveRevision", { revision: artifactRevision })}
      </Button>
    </div>
  </div>;
}
