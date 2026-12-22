import type { WebContents } from "electron";

/**
 * Real input on a plugin surface (a panel window or a docked view page) that
 * may raise the plugin's own sidebar page.
 *
 * Main observes the WebContents input pipeline before the page handles an
 * event; page scripts cannot emit these events and synthetic DOM clicks never
 * reach it. The observation is deliberately the same one the Browser popup
 * gate uses (Chromium's transient user activation lifespan, press and release
 * over-approximation), so a background timer, service, or tool call — which
 * never delivers input to a plugin surface — cannot open a page on its own.
 */
export const PLUGIN_USER_GESTURE_MS = 5_000;

const GESTURE_INPUTS = new Set([
  "mouseDown", "mouseUp", "keyDown", "rawKeyDown", "touchStart", "touchEnd", "pointerDown", "pointerUp",
]);

const tracked = new WeakSet<WebContents>();
const lastInputAt = new Map<number, number>();

/** Start observing real input for one panel or view web contents. */
export function trackPluginUserGesture(contents: WebContents): void {
  if (tracked.has(contents)) return;
  tracked.add(contents);
  const senderId = contents.id;
  contents.on("input-event", (_event, inputEvent) => {
    if (GESTURE_INPUTS.has(inputEvent.type)) lastInputAt.set(senderId, Date.now());
  });
  contents.once("destroyed", () => {
    lastInputAt.delete(senderId);
  });
}

/** Whether that surface received real user input inside the activation window. */
export function hasFreshPluginUserGesture(senderId: number | undefined, now = Date.now()): boolean {
  if (senderId === undefined) return false;
  const at = lastInputAt.get(senderId);
  return at !== undefined && now - at >= 0 && now - at <= PLUGIN_USER_GESTURE_MS;
}

/** Forget every observation; surfaces are also released on `destroyed`. */
export function resetPluginUserGestures(): void {
  lastInputAt.clear();
}
