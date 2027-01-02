import { useElapsedClock } from "../../hooks/use-elapsed-clock";
import { useTranslation } from "react-i18next";
import { formatModeRunElapsed, modeRunElapsedMs, type ModeRunElapsedInput } from "./mode-run-elapsed";

/** Refreshes only while the Host reports an active interval; never persists time. */
export function ModeRunElapsed({ run }: { run: ModeRunElapsedInput & { id: string; revision: number } }) {
  const { t } = useTranslation();
  const ticking = run.state === "running" && typeof run.activeSinceMs === "number" && Number.isFinite(run.activeSinceMs);
  const now = useElapsedClock(ticking);
  const elapsed = formatModeRunElapsed(modeRunElapsedMs(run, now), {
    day: "d",
    hour: "h",
    minute: "m",
    second: "s",
  });
  const label = t("modes.run.elapsed", { duration: elapsed });
  return <span className="mode-run-elapsed" title={label} aria-label={label}>{elapsed}</span>;
}
