import { useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { SessionGoal } from "@pi-desktop/shared";
import { Button, Input, Textarea } from "../../components/ui";
import { goalDraft, goalUpdateRequest, type GoalDraft } from "./goal-model";

/**
 * Editor of the session's goal: its objective, its acceptance criteria and the
 * two budget limits (issue #1995). The Host applies an edit to the goal record
 * at once and to the run that carries it from the next turn.
 */
export function GoalEditForm({
  goal,
  busy,
  conflict,
  onSave,
  onCancel,
  onReload,
}: {
  goal: SessionGoal;
  busy: boolean;
  /** The record moved under us; the user reloads before editing again. */
  conflict: boolean;
  onSave: (draft: GoalDraft) => void;
  onCancel: () => void;
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [draft, setDraft] = useState<GoalDraft>(() => goalDraft(goal));
  const invalid = goalUpdateRequest(goal, draft) === "invalid";
  const set = (field: keyof GoalDraft) => (value: string) => setDraft((current) => ({ ...current, [field]: value }));

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || invalid || conflict) return;
    onSave(draft);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <form
      className="goal-edit"
      aria-label={t("goalBar.editRegion")}
      onSubmit={submit}
      onKeyDown={onKeyDown}
      data-testid="goal-edit"
    >
      <label className="goal-edit-field goal-edit-objective" htmlFor={`${id}-objective`}>
        <span>{t("goalBar.objective")}</span>
        <Textarea
          id={`${id}-objective`}
          value={draft.objective}
          rows={3}
          autoFocus
          aria-invalid={!draft.objective.trim()}
          onChange={(event) => set("objective")(event.target.value)}
        />
      </label>
      <label className="goal-edit-field" htmlFor={`${id}-acceptance`}>
        <span>{t("goalBar.acceptance")}</span>
        <Textarea
          id={`${id}-acceptance`}
          value={draft.acceptance}
          rows={2}
          onChange={(event) => set("acceptance")(event.target.value)}
        />
      </label>
      <div className="goal-edit-budget">
        {(["maxTurns", "maxTokens"] as const).map((field) => (
          <label key={field} className="goal-edit-field" htmlFor={`${id}-${field}`}>
            <span>{t(`goalBar.${field}`)}</span>
            <Input
              id={`${id}-${field}`}
              inputMode="numeric"
              value={draft[field]}
              placeholder={t("goalBar.unlimited")}
              aria-invalid={invalid && Boolean(draft[field].trim())}
              onChange={(event) => set(field)(event.target.value)}
            />
          </label>
        ))}
      </div>
      <div className="goal-edit-footer">
        <span className="goal-edit-hint" role={invalid || conflict ? "alert" : undefined}>
          {conflict ? t("goalBar.errors.conflict") : invalid ? t("goalBar.errors.invalid") : t("goalBar.editHint")}
        </span>
        {conflict ? (
          <Button size="sm" variant="primary" type="button" disabled={busy} onClick={onReload}>
            {t("goalBar.reload")}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={onCancel}>
          {t("goalBar.cancel")}
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={busy || invalid || conflict}>
          {t("goalBar.save")}
        </Button>
      </div>
    </form>
  );
}
