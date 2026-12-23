/**
 * Delivers one validated plugin view reveal to the shell renderer.
 *
 * A sidebar reveal is a navigation destination opened from a trusted user
 * gesture, so it raises the main window through the same lifecycle path
 * session-open uses (recreating, restoring, waiting for the renderer, then
 * focusing) before sending exactly once. A work-panel reveal stays
 * focus-neutral.
 */
export type DeliverPluginViewRevealInput = {
  placement: "sidebar" | "workPanel";
  revealMainWindow: () => Promise<unknown> | unknown;
  send: () => void;
};

export async function deliverPluginViewReveal(
  input: DeliverPluginViewRevealInput,
): Promise<{ activated: boolean }> {
  let activated = false;
  if (input.placement === "sidebar") {
    try {
      await input.revealMainWindow();
      activated = true;
    } catch {
      activated = false;
    }
  }
  input.send();
  return { activated };
}
