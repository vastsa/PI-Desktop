import { Ellipsis, Pause, Pencil, Play, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  isModeRunOpen,
  type ModeControlAction,
  type ModeResolveAction,
  type ModeRun,
  type ModeUpdateRequest,
} from "@pi-desktop/shared";
import { Badge, Button, Panel, TooltipButton } from "../../components/ui";
import { useAppStore } from "../../stores/app-store";
import { modesApi, type ModeRunControlResult } from "./modes-api";
import { useModesStore } from "./modes-store";
import { applyRunUpdate, refreshModeRun } from "./modes-sync";
import { modeDisplayLabel } from "./mode-picker-model";
import { ModeRunEditForm } from "./ModeRunEditForm";
import { ModeRunElapsed } from "./ModeRunElapsed";
import { ModeArtifactReview } from "./ModeArtifactReview";
import {
  MODE_RUN_STATE_LABEL_KEYS,
  modeControlRequest,
  modeErrorMessage,
  modeResolveRequest,
  modeMeterRound,
  modeOverlayVisibility,
  modeRunControls,
  modeRunRounds,
  modeRunStateKey,
} from "./mode-run-model";
import "../../styles/modes.css";

const STATE_TONES = {
  running: "success",
  waitingApproval: "warning",
  blocked: "error",
  waitingInput: "neutral",
  error: "error",
  paused: "neutral",
  budgetExhausted: "warning",
} as const;

/** Reads the session's run when the session opens; pushes keep it current. */
export function useSessionModeRun(sessionId: string | null | undefined): ModeRun | null {
  const run = useModesStore((state) => (sessionId ? state.runs[sessionId] ?? null : null));
  useEffect(() => {
    if (!sessionId) return;
    void refreshModeRun(sessionId).catch((error: unknown) => {
      console.warn("[modes] run load failed", error);
    });
  }, [sessionId]);
  return run && isModeRunOpen(run.state) ? run : null;
}

/** Status and controls of the session's open staged run, above the composer. */
export function ModeRunStatusBar({ sessionId }: { sessionId: string }) {
  const run = useSessionModeRun(sessionId);
  if (!run) return null;
  return <ModeRunStatusPanel key={run.id} run={run} />;
}

export function ModeRunStatusPanel({ run }: { run: ModeRun }) {
  const { t } = useTranslation();
  const catalog = useModesStore((state) => state.catalog);
  const showToast = useAppStore((state) => state.showToast);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [editing, setEditing] = useState(false);
  const detailsLabel = t(run.composition?.objective === false ? "modes.run.request" : "modes.run.objective");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const stateKey = modeRunStateKey(run);
  const controls = modeRunControls(run);
  const rounds = modeRunRounds(run);
  const current = modeMeterRound(run);
  const useCurrentRound = run.modeId === "goal" || run.composition !== undefined;
  const decision = stateKey === "waitingApproval" ? run.workflowDecision : undefined;
  const showStatus = modeOverlayVisibility(run).goal || Boolean(run.lastError) ||
    (!decision && stateKey !== "running" && stateKey !== "waitingInput");
  const headingId = useId();
  const label = modeDisplayLabel(t, run.modeId, catalog);

  useEffect(() => setConfirmRemove(false), [run.revision]);

  const act = async (request: () => Promise<ModeRunControlResult>, after?: () => void) => {
    // One request per decision: a double click must not send a second one.
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const result = await request();
      applyRunUpdate(run.sessionId, result.run);
      after?.();
    } catch (error) {
      showToast(modeErrorMessage(t, error), { variant: "error" });
      void refreshModeRun(run.sessionId).catch(() => undefined);
    } finally {
      inFlight.current = false;
      setBusy(false);
      setConfirmRemove(false);
    }
  };
  const control = (action: ModeControlAction) => act(() => modesApi.controlRun(modeControlRequest(run, action)));
  const resolve = (action: ModeResolveAction, feedback?: string) => act(() => modesApi.resolveRun({
    ...modeResolveRequest(run, action), ...(feedback === undefined ? {} : { feedback }),
  }));
  const update = (request: ModeUpdateRequest) => act(() => modesApi.updateRun(request), () => setEditing(false));

  return <>
    {showStatus ? <section
      className="mode-run-bar"
      role="region"
      aria-label={t("modes.run.region")}
      aria-busy={busy}
      data-state={stateKey}
      data-testid="mode-run-bar"
    >
      <div className="mode-run-summary">
        <span className="mode-run-label">{label}</span>
        <span className="mode-run-stage" title={t("modes.run.stage")}>
          <span className="sr-only">{t("modes.run.stage")}: </span>
          {run.stageId}
        </span>
        <Badge tone={STATE_TONES[stateKey]} className="mode-run-state">
          {t(decision?.kind === "start" ? "modes.run.waitingStart" : MODE_RUN_STATE_LABEL_KEYS[stateKey])}
        </Badge>
        <span className="mode-run-metrics">
          <span className="mode-run-rounds">
            {useCurrentRound ? run.maxTurns == null
              ? t("modes.run.roundCurrent", { current })
              : t("modes.run.roundCurrentLimited", { current, max: run.maxTurns })
            : t("modes.run.rounds", { completed: rounds.completed, max: rounds.max })}
          </span>
          <ModeRunElapsed run={run} />
        </span>
        {run.lastError ? (
          <span className="mode-run-error" title={run.lastError}>
            {t("modes.run.lastError", { message: run.lastError })}
          </span>
        ) : null}
      </div>
      <div className="mode-run-actions">
        {confirmRemove ? (
          <>
            <span className="mode-run-confirm" role="alert">
              {t("modes.run.removeConfirm")}
            </span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmRemove(false)}>
              {t("modes.run.cancel")}
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void control("remove")}>
              {t("modes.run.removeConfirmAction")}
            </Button>
          </>
        ) : (
          <>
            {controls.approve && !run.workflowDecision ? (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void resolve("approve")}>
                {t("modes.run.approve")}
              </Button>
            ) : null}
            {controls.reject && !run.workflowDecision ? (
              <Button size="sm" disabled={busy} onClick={() => void resolve("reject")}>
                {t("modes.run.reject")}
              </Button>
            ) : null}
            {controls.pause ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("modes.run.pause")} disabled={busy} onClick={() => void control("pause")}>
                <Pause size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {controls.resume ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("modes.run.resume")} disabled={busy} onClick={() => void control("resume")}>
                <Play size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {controls.edit && !editing ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("modes.run.edit")} disabled={busy} onClick={() => setEditing(true)}>
                <Pencil size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {controls.remove ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("modes.run.remove")} disabled={busy} onClick={() => setConfirmRemove(true)}>
                <Trash2 size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            <TooltipButton className="icon-btn icon-btn-square mode-details-toggle" tooltip={detailsLabel}
              aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => setDetailsOpen((open) => !open)}>
              <Ellipsis size={16} aria-hidden="true" />
            </TooltipButton>
          </>
        )}
      </div>
      {!confirmRemove && detailsOpen ? (
        <div className="mode-run-details" id={detailsId} role="region" aria-label={detailsLabel} tabIndex={0}>
          <strong>{detailsLabel}</strong>
          <p>{run.input}</p>
        </div>
      ) : null}
      {editing ? (
        <ModeRunEditForm run={run} busy={busy} onSave={(request) => void update(request)} onCancel={() => setEditing(false)} />
      ) : null}
    </section> : null}
    {decision ? <section data-testid="mode-decision-card" data-kind={decision.kind} aria-labelledby={headingId} aria-busy={busy}>
      <Panel className="mode-decision-panel">
        <header className="mode-decision-header">
          <h3 id={headingId}>{decision.kind === "approval"
            ? t("modes.run.reviewArtifact", { revision: decision.artifactRevision })
            : t("modes.run.waitingStart")}</h3>
          <span className="mode-run-stage">{t("modes.run.stage")}: {run.stageId}</span>
        </header>
        {decision.kind === "approval" ? (
          <ModeArtifactReview key={JSON.stringify([run.sessionId, run.id, decision.artifactId, decision.artifactRevision])}
            run={run} approval={decision} busy={busy} onApprove={() => void resolve("approve")}
            onReject={(feedback) => void resolve("reject", feedback)} />
        ) : (
          <Button size="sm" variant="primary" disabled={busy || Boolean(run.activeTurnId)} onClick={() => void resolve("start")}>
            {decision.artifactRevision === undefined ? t("modes.run.startWork")
              : t("modes.run.startRevision", { revision: decision.artifactRevision })}
          </Button>
        )}
      </Panel>
    </section> : null}
  </>;
}
