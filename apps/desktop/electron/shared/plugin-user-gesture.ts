/**
 * Trusted user-gesture detection shared by the plugin panel preload.
 *
 * A plugin page must not be able to make the host believe a background timer,
 * network answer or synthetic event was a user click. Only events the browser
 * itself reports as trusted (`isTrusted`) of a kind people cause count, and the
 * window stays open only for the task that dispatched the event: the bridge
 * call made directly from the page handler sees it, a later timer does not.
 */
export const PLUGIN_USER_GESTURE_EVENTS = new Set([
  "click",
  "dblclick",
  "auxclick",
  "contextmenu",
  "keydown",
  "keyup",
  "keypress",
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "touchstart",
  "touchend",
  "input",
  "change",
  "submit",
]);

export type PluginUserGestureEvent = {
  isTrusted?: unknown;
  type?: unknown;
};

export function isPluginUserGestureEvent(
  event: PluginUserGestureEvent | null | undefined,
): boolean {
  return (
    !!event &&
    event.isTrusted === true &&
    typeof event.type === "string" &&
    PLUGIN_USER_GESTURE_EVENTS.has(event.type)
  );
}

export type PluginUserGestureState = {
  observe: (event: PluginUserGestureEvent | null | undefined) => void;
  active: () => boolean;
};

/**
 * State for one page. `scheduleReset` is called after a trusted gesture; the
 * caller runs the supplied reset once the current task has finished.
 */
export function createPluginUserGestureState(
  scheduleReset: (reset: () => void) => void,
): PluginUserGestureState {
  let active = false;
  return {
    observe(event) {
      if (!isPluginUserGestureEvent(event)) return;
      active = true;
      scheduleReset(() => {
        active = false;
      });
    },
    active() {
      return active;
    },
  };
}
