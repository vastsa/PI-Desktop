/**
 * Delivers one validated plugin view reveal to the shell renderer.
 *
 * A sidebar reveal from a trusted user gesture raises the main window through
 * the same lifecycle path session-open uses (recreating, restoring, waiting
 * for the renderer, then focusing) before sending exactly once. Background or
 * gesture-free sidebar reveals and all work-panel reveals stay focus-neutral.
 */
export type DeliverPluginViewRevealInput = {
  placement: "sidebar" | "workPanel";
  userGesture?: boolean;
  revealMainWindow: () => Promise<unknown> | unknown;
  send: () => void;
};

export async function deliverPluginViewReveal(
  input: DeliverPluginViewRevealInput,
): Promise<{ activated: boolean }> {
  let activated = false;
  if (input.placement === "sidebar" && input.userGesture === true) {
    try {
      const revealed = await input.revealMainWindow();
      activated = revealed === true;
    } catch {
      activated = false;
    }
  }
  input.send();
  return { activated };
}
