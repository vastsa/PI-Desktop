/**
 * Decides whether one completed desktop-control operation may bring the main
 * window forward before its renderer event is delivered.
 *
 * Only a successful `session/open` that a plugin issued from a trusted user
 * gesture in its own UI qualifies. MCP callers, background plugin work, other
 * operations, and operations without a resolved session stay focus-neutral:
 * they still deliver their renderer event exactly as before.
 */
export type SessionOpenActivationInput = {
  operationId: string;
  source?: "mcp" | "plugin";
  userGesture?: boolean;
  selectSessionId?: string | null;
};

export type ControlRendererEvent = {
  reason: string;
  projectPath?: string | null;
  selectSessionId?: string;
};

export function shouldActivateSessionOpen(input: SessionOpenActivationInput): boolean {
  return (
    input.operationId === "session/open" &&
    input.source === "plugin" &&
    input.userGesture === true &&
    typeof input.selectSessionId === "string" &&
    input.selectSessionId.trim().length > 0
  );
}

export type DeliverControlRendererEventInput = {
  event: ControlRendererEvent | null;
  operationId: string;
  source?: "mcp" | "plugin";
  userGesture?: boolean;
  revealMainWindow: () => Promise<unknown> | unknown;
  send: (event: ControlRendererEvent) => void;
};

/**
 * Reveal the main window before delivering an explicit session-open event,
 * then send that one event once. A reveal failure never duplicates or drops
 * the navigation event.
 */
export async function deliverControlRendererEvent(
  input: DeliverControlRendererEventInput,
): Promise<{ activated: boolean }> {
  if (!input.event) return { activated: false };
  const activate = shouldActivateSessionOpen({
    operationId: input.operationId,
    source: input.source,
    userGesture: input.userGesture,
    selectSessionId: input.event.selectSessionId,
  });
  let activated = false;
  if (activate) {
    try {
      await input.revealMainWindow();
      activated = true;
    } catch {
      activated = false;
    }
  }
  input.send(input.event);
  return { activated };
}
