import { Ellipsis, Pause, Pencil, Play, Square, Trash2 } from "lucide-react";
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
import { GoalBarPanel, useSessionGoal } from "../goals/GoalBar";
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

export { useSessionModeRun } from "./use-session-mode-run";

/** Load every open run when the session opens; each panel owns its controls. */
export function ModeRunStatusBar({ sessionId }: { sessionId: string }) {
  const runs = useModesStore((state) => state.runs[sessionId]);
  const goal = useSessionGoal(sessionId);
  useEffect(() => {
    if (!sessionId) return;
    void refreshModeRun(sessionId).catch((error: unknown) => {
      console.warn("[modes] run load failed", error);
    });
  }, [sessionId]);
  const legacyRun = runs?.find((run) => run.id === goal?.lastRunId && !run.composition);
  const showLegacy = goal && !runs?.some((run) => run.modeId === "goal" && run.composition);
  return <>
    {showLegacy ? <GoalBarPanel key={sessionId} goal={goal} run={legacyRun} /> : null}
    {runs?.filter((run) => !showLegacy || run.id !== legacyRun?.id).map((run) => <ModeRunStatusPanel key={run.id} run={run} />)}
  </>;
}

export function ModeRunStatusPanel({ run }: { run: ModeRun }) {
  const { t } = useTranslation();
  const catalog = useModesStore((state) => state.catalog);
  const showToast = useAppStore((state) => state.showToast);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [confirmControl, setConfirmControl] = useState<"stop" | "remove" | null>(null);
  const [panel, setPanel] = useState<"edit" | "details" | null>(null);
  const editing = panel === "edit";
  const detailsOpen = panel === "details";
  const hasAcceptance = run.composition?.objective === true;
  const detailsLabel = t(run.composition?.objective === false ? "modes.run.request" : "modes.run.objective");
  const detailsToggle = hasAcceptance ? t(detailsOpen ? "goalBar.collapse" : "goalBar.expand") : detailsLabel;
  const detailsId = useId();
  const stateKey = modeRunStateKey(run);
  const controls = modeRunControls(run);
  const multiRound = run.composition ? run.details?.multiRound === true : true;
  const objectiveEditable = run.composition ? run.details?.objectiveEditable === true : true;
  const rounds = modeRunRounds(run);
  const current = modeMeterRound(run);
  const useCurrentRound = run.modeId === "goal" || run.composition !== undefined;
  const decision = stateKey === "waitingApproval" || (stateKey === "budgetExhausted" && run.workflowDecision?.kind === "start")
    ? run.workflowDecision : undefined;
  const needsBudget = decision?.kind === "start" && (stateKey === "budgetExhausted" ||
    (run.maxTurns != null && run.roundsCompleted >= run.maxTurns) || (run.maxTokens != null && run.tokensUsed >= run.maxTokens));
  const showStatus = isModeRunOpen(run.state) && modeOverlayVisibility(run).goal;
  const headingId = useId();
  const label = modeDisplayLabel(t, run.modeId, catalog);

  useEffect(() => setConfirmControl(null), [run.revision]);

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
      setConfirmControl(null);
    }
  };
  const control = (action: ModeControlAction) => act(() => modesApi.controlRun(modeControlRequest(run, action)), () => {
    if (action === "resume" && run.modeId === "goal") {
      // Host can close a sibling Plan and reset the session selection atomically.
      void Promise.all([refreshModeRun(run.sessionId), useAppStore.getState().refreshSessions()])
        .catch((error) => showToast(modeErrorMessage(t, error), { variant: "error" }));
    }
  });
  const resolve = (action: ModeResolveAction, feedback?: string) => act(() => modesApi.resolveRun({
    ...modeResolveRequest(run, action), ...(feedback === undefined ? {} : { feedback }),
  }));
  const update = (request: ModeUpdateRequest) => act(() => modesApi.updateRun(request), () => setPanel(null));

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
        {confirmControl ? (
          <>
            <span className="mode-run-confirm" role="alert">
              {t(confirmControl === "stop" ? "modes.run.stopConfirm" : "modes.run.removeConfirm")}
            </span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmControl(null)}>
              {t("modes.run.cancel")}
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void control(confirmControl)}>
              {t(confirmControl === "stop" ? "modes.run.stopConfirmAction" : "modes.run.removeConfirmAction")}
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
            {controls.edit && (multiRound || objectiveEditable || hasAcceptance) && !editing && !needsBudget ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("modes.run.edit")} disabled={busy}
                onClick={() => setPanel("edit")}>
                <Pencil size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {run.composition && controls.stop ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("modes.run.stopConfirmAction")} disabled={busy} onClick={() => setConfirmControl("stop")}>
                <Square size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {controls.remove ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("modes.run.remove")} disabled={busy} onClick={() => setConfirmControl("remove")}>
                <Trash2 size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            <TooltipButton className="icon-btn icon-btn-square mode-details-toggle" tooltip={detailsToggle}
              aria-expanded={detailsOpen} aria-controls={detailsOpen ? detailsId : undefined}
              onClick={() => setPanel(detailsOpen ? null : "details")}>
              <Ellipsis size={16} aria-hidden="true" />
            </TooltipButton>
          </>
        )}
      </div>
      {!confirmControl && detailsOpen ? (
        <div className="mode-run-details" id={detailsId} role="region" aria-label={detailsLabel} tabIndex={0}>
          <strong>{detailsLabel}</strong>
          <p>{run.input}</p>
          {hasAcceptance ? <div className="mode-run-acceptance">
            <strong>{t("goalBar.acceptance")}</strong>
            <p className={run.details?.acceptance ? undefined : "mode-run-details-empty"}>
              {run.details?.acceptance || t("goalBar.noAcceptance")}
            </p>
          </div> : null}
          {run.details?.multiRound ? <dl className="goal-bar-facts mode-run-budget-details">
            <div className="goal-bar-fact"><dt>{t("goalBar.maxTurns")}</dt><dd>{run.maxTurns ?? t("goalBar.unlimited")}</dd></div>
            <div className="goal-bar-fact"><dt>{t("goalBar.maxTokens")}</dt><dd>{run.maxTokens ?? t("goalBar.unlimited")}</dd></div>
            <div className="goal-bar-fact mode-run-usage"><dt>{t("goalBar.usage")}</dt><dd>{t("modes.run.rounds", rounds)} · {t("goalBar.tokensUsed", { used: run.tokensUsed })}</dd></div>
          </dl> : null}
          {run.stageUsage && (run.stageUsage.maxTurns !== null || run.stageUsage.maxTokens !== null) ? (
            <dl className="goal-bar-facts mode-run-budget-details">
              <div className="goal-bar-fact"><dt>{t("modes.run.stage")}</dt><dd>{run.stageId}</dd></div>
              <div className="goal-bar-fact"><dt>{t("goalBar.maxTurns")}</dt><dd>{run.stageUsage.maxTurns ?? t("goalBar.unlimited")}</dd></div>
              <div className="goal-bar-fact"><dt>{t("goalBar.maxTokens")}</dt><dd>{run.stageUsage.maxTokens ?? t("goalBar.unlimited")}</dd></div>
              <div className="goal-bar-fact mode-run-usage"><dt>{t("goalBar.usage")}</dt>
                <dd>{t("modes.run.rounds", modeRunRounds(run.stageUsage))} · {t("goalBar.tokensUsed", { used: run.stageUsage.tokensUsed })}</dd>
              </div>
            </dl>
          ) : null}
        </div>
      ) : null}
      {editing && !needsBudget && (multiRound || objectiveEditable || hasAcceptance) ? (
        <ModeRunEditForm run={run} busy={busy} budgetOnly={!objectiveEditable} showBudget={multiRound}
          showAcceptance={hasAcceptance} onSave={(request) => void update(request)} onCancel={() => setPanel(null)} />
      ) : null}
    </section> : null}
    {decision ? <section data-testid="mode-decision-card" data-kind={decision.kind} aria-labelledby={headingId} aria-busy={busy}>
      <Panel className="mode-decision-panel">
        <header className="mode-decision-header">
          <h3 id={headingId}>{decision.kind === "approval"
            ? t("modes.run.reviewArtifact", { revision: decision.artifactRevision })
            : t("modes.run.waitingStart")}</h3>
          <span className="mode-run-stage">{t("modes.run.stage")}: {run.stageId}</span>
          {run.currentRound != null && (
            <span className="mode-run-stage">{t("modes.run.roundCurrent", { current: run.currentRound })}</span>
          )}
        </header>
        {decision.kind === "start" && run.lastError === "MODE_INTERLUDE_INTERRUPTED" ? (
          <p role="status">{t("modes.run.queueReplyInterrupted")}</p>
        ) : null}
        {decision.kind === "approval" ? (
          <ModeArtifactReview key={JSON.stringify([run.sessionId, run.id, decision.artifactId, decision.artifactRevision])}
            run={run} approval={decision} busy={busy} onApprove={() => void resolve("approve")}
            onReject={(feedback) => void resolve("reject", feedback)} />
        ) : needsBudget ? <>
          <p role="status">{t("modes.run.startBudgetExhausted")}</p>
          <Button size="sm" disabled={busy || editing} onClick={() => setPanel("edit")}>{t("modes.run.adjustBudget")}</Button>
          <Button size="sm" disabled={busy} onClick={() => void control("stop")}>{t("modes.run.abandon")}</Button>
          {editing && <ModeRunEditForm budgetOnly run={run} busy={busy} onSave={(request) => void update(request)} onCancel={() => setPanel(null)} />}
        </> : (
          <Button size="sm" variant="primary" disabled={busy || Boolean(run.activeTurnId)} onClick={() => void resolve("start")}>
            {decision.artifactRevision === undefined ? t("modes.run.startWork")
              : t("modes.run.startRevision", { revision: decision.artifactRevision })}
          </Button>
        )}
      </Panel>
    </section> : null}
  </>;
}
