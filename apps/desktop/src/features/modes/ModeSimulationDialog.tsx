import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ModeDefinition } from "@pi-desktop/shared";
import { Button, OverlayBackdrop } from "../../components/ui";
import { portalToBody } from "../../lib/portal-visibility";
import { useModalDialog } from "../../lib/use-modal-dialog";
import { createSimulation, stepSimulation } from "./mode-simulation";

export function ModeSimulationDialog({ definition, onClose }: { definition: ModeDefinition; onClose: () => void }) {
  const { t } = useTranslation();
  const titleId = useId();
  const noticeId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [state, setState] = useState(() => createSimulation(definition));
  useModalDialog(dialog, { onClose, initialFocusRef: heading });

  return portalToBody(
    <OverlayBackdrop className="overlay" role="presentation" onClick={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div ref={dialog} className="dialog mode-simulation-dialog" role="dialog" aria-modal="true"
        aria-labelledby={titleId} aria-describedby={noticeId} data-testid="mode-simulation-dialog">
        <header>
          <h2 ref={heading} tabIndex={-1} id={titleId}>{t("modes.editor.simulate")}</h2>
          <p id={noticeId}>{t("modes.editor.simulationNotice")}</p>
        </header>
        <dl className="mode-simulation-state" aria-live="polite">
          <dt>{t("modes.editor.stage")}</dt><dd><code>{state.stageId}</code></dd>
          <dt>{t("modes.editor.phaseLabel")}</dt><dd>{t(`modes.editor.phase.${state.phase}`)}</dd>
          <dt>{t("modes.editor.rounds")}</dt><dd>{state.roundsCompleted}</dd>
          <dt>{t("modes.editor.stageRounds")}</dt><dd>{state.stageRounds[state.stageId] ?? 0}</dd>
          <dt>{t("modes.editor.objective")}</dt><dd>{state.objective || t("modes.editor.empty")}</dd>
          <dt>{t("modes.editor.inputs")}</dt><dd>{state.inputs.join(", ") || t("modes.editor.empty")}</dd>
          <dt>{t("modes.editor.outputs")}</dt><dd>{state.outputs.join(", ") || t("modes.editor.empty")}</dd>
        </dl>
        <section aria-label={t("modes.editor.trace")} className="mode-simulation-trace" tabIndex={0}>
          <h3>{t("modes.editor.trace")}</h3>
          <ol>{state.trace.map((entry, index) => <li key={index}>{entry}</li>)}</ol>
        </section>
        <div className="mode-simulation-actions">
          {state.actions.map((action) => (
            <Button key={action} type="button" size="sm" variant="secondary" onClick={(event) => {
              const next = stepSimulation(definition, state, action);
              if (!next.actions.includes(action) && dialog.current?.contains(document.activeElement) && document.activeElement === event.currentTarget) {
                heading.current?.focus();
              }
              setState(next);
            }}>{t(`modes.editor.action.${action}`)}</Button>
          ))}
          <Button type="button" size="sm" variant="ghost" onClick={() => setState(createSimulation(definition))}>
            {t("modes.editor.restart")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t("common.close")}</Button>
        </div>
      </div>
    </OverlayBackdrop>,
  );
}
