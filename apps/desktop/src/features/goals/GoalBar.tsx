import { ChevronDown, ChevronUp, Pause, Pencil, Play, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionGoal } from "@pi-desktop/shared";
import { Badge, Button, TooltipButton } from "../../components/ui";
import { useAppStore } from "../../stores/app-store";
import { useSessionModeRun } from "../modes/ModeRunStatusBar";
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
export function GoalBar({ sessionId }: { sessionId: string }) {
  const goal = useSessionGoal(sessionId);
  if (!goal) return null;
  // A different session starts collapsed and unedited.
  return <GoalBarPanel key={sessionId} goal={goal} />;
}

export function GoalBarPanel({ goal, defaultExpanded = false }: { goal: SessionGoal; defaultExpanded?: boolean }) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const run = useSessionModeRun(goal.sessionId);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [editing, setEditing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const detailsId = useId();
  const controls = goalControls(goal);
  const turns = goalTurns(goal);

  // A new revision is a new decision point: an armed Clear does not carry over.
  useEffect(() => setConfirmClear(false), [goal.revision]);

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

  const toggleStatus = () =>
    act(async () => {
      applyGoalUpdate(goal.sessionId, await setGoalPaused(goal, goal.status === "active"));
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

  // While a mode run carries this goal, the run's own bar is the single
  // source of truth: it already reports the round budget, elapsed time and
  // pause/edit/remove for the very same objective. Stacking the durable bar
  // above it showed one goal twice, in two vocabularies ("Active" vs
  // "Running") and with two identical counters ("0/20 turns" vs
  // "Rounds 0/20"). The durable bar returns once the run closes.
  if (run) return null;
  return (
    <section
      className="goal-bar"
      role="region"
      aria-label={t("goalBar.region")}
      aria-busy={busy}
      data-status={goal.status}
      data-testid="goal-bar"
    >
      <div className="goal-bar-summary">
        <span className="goal-bar-dot" aria-hidden="true" />
        <Badge tone={STATUS_TONES[goal.status]} className="goal-bar-status">
          {t(GOAL_STATUS_LABEL_KEYS[goal.status])}
        </Badge>
        <span className="goal-bar-objective" title={goal.objective}>
          {goal.objective}
        </span>
        <span className="goal-bar-turns">
          {turns.max === null
            ? t("goalBar.turnsUsed", { used: turns.used })
            : t("goalBar.turns", { used: turns.used, max: turns.max })}
        </span>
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
            {controls.pause ? (
              <TooltipButton
                className="icon-btn icon-btn-square"
                tooltip={t("goalBar.pause")}
                disabled={busy}
                onClick={() => void toggleStatus()}
              >
                <Pause size={14} aria-hidden="true" />
              </TooltipButton>
            ) : null}
            {controls.resume ? (
              <TooltipButton
                className="icon-btn icon-btn-square"
                tooltip={t("goalBar.resume")}
                disabled={busy}
                onClick={() => void toggleStatus()}
              >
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
