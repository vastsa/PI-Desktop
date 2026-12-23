import { ChevronDown, ChevronUp, Pause, Pencil, Play, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isModeRunOpen, isSessionGoalClosed, type ModeRun, type SessionGoal } from "@pi-desktop/shared";
import { Badge, Button, TooltipButton } from "../../components/ui";
import { useAppStore } from "../../stores/app-store";
import { ModeRunElapsed } from "../modes/ModeRunElapsed";
import { modesApi } from "../modes/modes-api";
import { applyRunUpdate } from "../modes/modes-sync";
import { modeControlRequest, modeRunControls, modeRunRounds, modeRunStateKey, MODE_RUN_STATE_LABEL_KEYS } from "../modes/mode-run-model";
import { clearGoal, saveGoalEdit, setGoalPaused } from "./goal-actions";
import {
  GOAL_STATUS_LABEL_KEYS,
  goalControls,
  goalErrorMessage,
  goalTurns,
  type GoalDraft,
} from "./goal-model";
import { useGoalsStore } from "./goals-store";
import { applyGoalUpdate, refreshSessionGoal } from "./goals-sync";
import { GoalEditForm } from "./GoalEditForm";
import "../../styles/goals.css";

const STATUS_TONES = {
  active: "success",
  paused: "neutral",
  achieved: "success",
  abandoned: "neutral",
} as const;

/** Reads the session's goal when the session opens; `goals.changed` keeps it. */
export function useSessionGoal(sessionId: string | null | undefined): SessionGoal | null {
  const goal = useGoalsStore((state) => (sessionId ? state.goals[sessionId] ?? null : null));
  useEffect(() => {
    if (!sessionId) return;
    void refreshSessionGoal(sessionId).catch((error: unknown) => {
      console.warn("[goals] goal load failed", error);
    });
  }, [sessionId]);
  return goal;
}

/**
 * The session's durable goal, attached above the composer (issue #1995).
 *
 * A session without a goal renders nothing, so every non-Goal session looks
 * exactly as it did before. The bar is the only place a goal is paused,
 * edited or cleared; starting one stays the Goal-mode send in the composer.
 */
export function GoalBar({ sessionId, currentRun }: { sessionId: string; currentRun?: ModeRun | null }) {
  const goal = useSessionGoal(sessionId);
  const run = currentRun ?? null;
  if (!goal) return null;
  // A different session starts collapsed and unedited. Goal and run share one
  // composer surface; the goal remains the longer-lived identity.
  return <GoalBarPanel key={sessionId} goal={goal} run={run} />;
}

export function GoalBarPanel({ goal, run, defaultExpanded = false }: { goal: SessionGoal; run?: ModeRun | null; defaultExpanded?: boolean }) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [editing, setEditing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const detailsId = useId();
  const controls = goalControls(goal);
  // A closed Goal is final; a leftover open run must not re-expose run controls.
  const activeRun = !isSessionGoalClosed(goal.status) && run?.modeId === "goal" && isModeRunOpen(run.state) ? run : null;
  const runControls = activeRun ? modeRunControls(activeRun) : null;
  const runState = activeRun ? modeRunStateKey(activeRun) : null;
  const runRounds = activeRun ? modeRunRounds(activeRun) : null;
  const turns = goalTurns(goal);

  // A new revision is a new decision point: an armed Clear does not carry over.
  useEffect(() => { setConfirmClear(false); setConfirmStop(false); }, [goal.revision, activeRun?.id, activeRun?.revision]);

  const act = async (request: () => Promise<void>): Promise<void> => {
    // One request per decision: a double click must not send a second one.
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await request();
    } catch (error) {
      showToast(goalErrorMessage(t, error), { variant: "error" });
      void refreshSessionGoal(goal.sessionId).catch(() => undefined);
    } finally {
      inFlight.current = false;
      setBusy(false);
      setConfirmClear(false);
    }
  };

  const runAction = (action: "pause" | "resume") => act(async () => {
    if (!activeRun) return;
    if (action === "resume" && goal.status === "active") {
      const result = await modesApi.controlRun(modeControlRequest(activeRun, action));
      applyRunUpdate(goal.sessionId, result.run);
      return;
    }
    const updated = await setGoalPaused(goal, action === "pause");
    if (updated) applyGoalUpdate(goal.sessionId, updated);
  });

  const setPersistentPaused = (paused: boolean) => act(async () => {
    const updated = await setGoalPaused(goal, paused);
    if (updated) applyGoalUpdate(goal.sessionId, updated);
  });

  const stopRun = () => act(async () => {
    if (!activeRun) return;
    const result = await modesApi.controlRun(modeControlRequest(activeRun, "stop"));
    applyRunUpdate(goal.sessionId, result.run);
  });

  const clear = () =>
    act(async () => {
      await clearGoal(goal);
      applyGoalUpdate(goal.sessionId, null);
    });

  const save = (draft: GoalDraft) =>
    act(async () => {
      const outcome = await saveGoalEdit({ goal, draft, run });
      if (outcome.status === "conflict") {
        setConflict(true);
        return;
      }
      setConflict(false);
      setEditing(false);
      if (outcome.status === "saved") applyGoalUpdate(goal.sessionId, outcome.goal);
    });

  const reload = () => {
    setConflict(false);
    void refreshSessionGoal(goal.sessionId).catch(() => undefined);
  };

  return (
    <section
      className="goal-bar"
      role="region"
      aria-label={t("goalBar.region")}
      aria-busy={busy}
      data-status={goal.status}
      data-run-state={activeRun ? runState : undefined}
      data-testid="goal-bar"
    >
      <div className="goal-bar-summary">
        <span className="goal-bar-dot" aria-hidden="true" />
        <Badge tone={activeRun && runState ? (runState === "running" ? "success" : runState === "error" || runState === "blocked" ? "error" : "neutral") : STATUS_TONES[goal.status]} className="goal-bar-status">
          {activeRun && runState ? t(MODE_RUN_STATE_LABEL_KEYS[runState]) : t(GOAL_STATUS_LABEL_KEYS[goal.status])}
        </Badge>
        <span className="goal-bar-objective" title={goal.objective}>
          {goal.objective}
        </span>
        {activeRun && runState && runRounds ? (
          <>
            <span className="goal-bar-run-stage" title={t("modes.run.stage")}>{activeRun.stageId}</span>
            <span className="goal-bar-turns">{t("modes.run.rounds", { completed: runRounds.completed, max: runRounds.max })}</span>
            <ModeRunElapsed run={activeRun} />
            {activeRun.lastError ? <span className="mode-run-error" title={activeRun.lastError}>{t("modes.run.lastError", { message: activeRun.lastError })}</span> : null}
          </>
        ) : (
          <span className="goal-bar-turns">{turns.max === null ? t("goalBar.turnsUsed", { used: turns.used }) : t("goalBar.turns", { used: turns.used, max: turns.max })}</span>
        )}
      </div>
      <div className="goal-bar-actions">
        {confirmClear ? (
          <>
            <span className="goal-bar-confirm" role="alert">
              {t("goalBar.clearConfirm")}
            </span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmClear(false)}>
              {t("goalBar.cancel")}
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void clear()}>
              {t("goalBar.clearConfirmAction")}
            </Button>
          </>
        ) : (
          <>
            {!activeRun && controls.pause ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("goalBar.pause")} disabled={busy} onClick={() => void setPersistentPaused(true)}>
                <Pause size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {activeRun && runControls?.pause ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("goalBar.pause")} disabled={busy}
                onClick={() => void runAction("pause")}>
                <Pause size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {!activeRun && controls.resume ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("goalBar.resume")} disabled={busy} onClick={() => void setPersistentPaused(false)}>
                <Play size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {activeRun && runControls?.resume ? (
              <TooltipButton className="icon-btn icon-btn-square" tooltip={t("goalBar.resume")} disabled={busy}
                onClick={() => void runAction("resume")}>
                <Play size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {controls.edit && !editing ? (
              <TooltipButton
                className="icon-btn icon-btn-square"
                tooltip={t("goalBar.edit")}
                disabled={busy}
                onClick={() => {
                  setEditing(true);
                  setExpanded(true);
                }}
              >
                <Pencil size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {controls.expand ? (
              <TooltipButton
                className="icon-btn icon-btn-square"
                tooltip={expanded ? t("goalBar.collapse") : t("goalBar.expand")}
                aria-expanded={expanded}
                aria-controls={detailsId}
                disabled={busy}
                onClick={() => setExpanded((current) => !current)}
              >
                {expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
              </TooltipButton>
            ) : null}
            {activeRun && runControls?.stop ? (confirmStop ? (
              <>
                <span className="goal-bar-confirm" role="alert">{t("modes.run.stopConfirm")}</span>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmStop(false)}>{t("modes.run.cancel")}</Button>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => void stopRun()}>{t("modes.run.stopConfirmAction")}</Button>
              </>
            ) : <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmStop(true)}>{t("modes.run.stop")}</Button>) : null}
            {controls.clear ? (
              <TooltipButton
                className="icon-btn icon-btn-square"
                tooltip={t("goalBar.clear")}
                disabled={busy}
                onClick={() => setConfirmClear(true)}
              >
                <Trash2 size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
          </>
        )}
      </div>
      {expanded ? (
        <div className="goal-bar-details" id={detailsId}>
          <dl className="goal-bar-facts">
            <div className="goal-bar-fact">
              <dt>{t("goalBar.objective")}</dt>
              <dd className="goal-bar-objective-full">{goal.objective}</dd>
            </div>
            {goal.acceptance ? (
              <div className="goal-bar-fact">
                <dt>{t("goalBar.acceptance")}</dt>
                <dd className="goal-bar-acceptance">{goal.acceptance}</dd>
              </div>
            ) : null}
            <div className="goal-bar-fact">
              <dt>{t("goalBar.maxTurns")}</dt>
              <dd>{goal.maxTurns ?? t("goalBar.unlimited")}</dd>
            </div>
            <div className="goal-bar-fact">
              <dt>{t("goalBar.maxTokens")}</dt>
              <dd>{goal.maxTokens ?? t("goalBar.unlimited")}</dd>
            </div>
            <div className="goal-bar-fact">
              <dt>{t("goalBar.usage")}</dt>
              <dd>
                {turns.max === null
                  ? t("goalBar.turnsUsed", { used: turns.used })
                  : t("goalBar.turns", { used: turns.used, max: turns.max })}
                {" · "}
                {t("goalBar.tokensUsed", { used: goal.tokensUsed })}
              </dd>
            </div>
          </dl>
          {/* The Host audits the checkpoint structurally; it never verifies that
              the work was actually done, and the bar must not imply otherwise. */}
          <p className="goal-bar-evidence">{t("goalBar.evidenceNote")}</p>
        </div>
      ) : null}
      {editing ? (
        <GoalEditForm
          goal={goal}
          busy={busy}
          conflict={conflict}
          onSave={(draft) => void save(draft)}
          onCancel={() => {
            setEditing(false);
            setConflict(false);
          }}
          onReload={reload}
        />
      ) : null}
    </section>
  );
}
