// Long-lived task feedback only. Don't retime finite transitions (some own
// unmount callbacks), user content, or animation authored by plugins.
const STATUS_LOOPS = new Set([
  "project-run-breathe", "working-indicator-dot", "activity-marker-pulse",
  "tool-row-state-pulse", "tool-spinner-turn", "text-shimmer-sweep",
  "subagent-avatar-spin", "subagent-avatar-pulse", "subagent-creating-pulse",
  "todo-dock-shimmer-sweep", "dock-live-pulse", "background-task-pulse",
  "scheduled-live-pulse",
]);
const STEP_MS = 100;

/** Keep native CSS ownership (including pseudo-elements and cancellation).
 * Step the whole effect, not each interval between its CSS keyframes. Matching
 * start times keep independently mounted indicators on the same frame grid. */
export function installStatusMotion(win: Window) {
  const doc = win.document;
  const reduced = win.matchMedia("(prefers-reduced-motion: reduce)");
  const enabled = () => !doc.hidden && doc.hasFocus() && !reduced.matches;

  function sync(animation: Animation, active: boolean) {
    if (!(animation instanceof CSSAnimation) || !STATUS_LOOPS.has(animation.animationName)) return;
    const effect = animation.effect;
    if (!effect || effect.getTiming().iterations !== Infinity) return;
    const { duration } = effect.getTiming();
    if (typeof duration !== "number" || duration <= 0) return;
    const steps = Math.max(1, Math.round(duration / STEP_MS));
    effect.updateTiming({ duration: steps * STEP_MS, easing: `steps(${steps}, end)` });
    animation.playbackRate = active ? 1 : 0;
    if (active) animation.startTime = 0;
  }

  function onStart(event: AnimationEvent) {
    if (!STATUS_LOOPS.has(event.animationName) || !(event.target instanceof Element)) return;
    // A ::before animation fires on its originating element.
    const active = enabled();
    for (const animation of event.target.getAnimations({ subtree: !!event.pseudoElement })) {
      sync(animation, active);
    }
  }

  function syncWindow() {
    const active = enabled();
    for (const animation of doc.getAnimations()) sync(animation, active);
  }

  doc.addEventListener("animationstart", onStart, true);
  doc.addEventListener("visibilitychange", syncWindow);
  win.addEventListener("focus", syncWindow);
  win.addEventListener("blur", syncWindow);
  reduced.addEventListener("change", syncWindow);
  syncWindow();
  return () => {
    doc.removeEventListener("animationstart", onStart, true);
    doc.removeEventListener("visibilitychange", syncWindow);
    win.removeEventListener("focus", syncWindow);
    win.removeEventListener("blur", syncWindow);
    reduced.removeEventListener("change", syncWindow);
  };
}
