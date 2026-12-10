/*
  Closeup demo: the reasoning control, at the size where its ticks are readable.

  `ThinkingLevelSlider` is the shipped component — the native range that owns
  keyboard, drag and accessibility, the pill thumb, and the tick row. It is
  rendered inside the same `.composer-model-reasoning` block the model menu uses,
  so nothing here is a second version of the control.

  The beat patches `level`; the control is a prop-driven one, so the thumb moves
  without a click. That is the point of a closeup: the framing does the work, and
  the crop shows which of the seven session levels is selected.
*/
import { useTranslation } from "react-i18next";
import type { SessionThinkingLevel } from "@pi-desktop/shared";
import { ThinkingLevelSlider } from "@renderer/features/chat/composer/ThinkingLevelSlider";
import { readString, useDrivenState } from "../demo-state";
import { SLIDER_LEVELS, type DemoState } from "../fixtures";

export function SliderStage({ state }: { state: DemoState }) {
  const { t } = useTranslation();
  const [level, setLevel] = useDrivenState(readString(state, "level", "medium"));

  // The demo's commit is local: it records the level and confirms it. The real
  // control's optimistic-then-confirmed sequence still runs, because that lives
  // inside the slider.
  const commit = async (next: SessionThinkingLevel): Promise<boolean> => {
    setLevel(next);
    return true;
  };

  return (
    <div className="composer-model-reasoning demo-slider" data-demo-part="slider">
      <span className="composer-model-reasoning-label" aria-hidden="true">
        {t("chat.reasoningShort")}
      </span>
      <ThinkingLevelSlider
        levels={SLIDER_LEVELS}
        level={level}
        label={t("chat.reasoningLevel")}
        commit={commit}
      />
    </div>
  );
}
