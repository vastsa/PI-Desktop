import type { McpControlInvokeInput, McpControlOperation } from "./mcp-control";

/**
 * UI operations drive an existing renderer command through the same
 * main-process path as the native application menu. They are plugin-only:
 * the renderer command has no IPC channel of its own, so neither the local
 * MCP control plane nor a remote backend can reach it.
 */
export const UI_CONTROL_OPERATIONS: McpControlOperation[] = [
  {
    id: "ui/newTask",
    channel: "internal:ui",
    risk: "write",
    description:
      "Open a new unsent task in the main window, like the native New Task menu command.",
    argumentShape: [],
    pluginOnly: true,
  },
];

export type UiNewTaskInvoker = (input: McpControlInvokeInput) => Promise<unknown>;

function uiControlError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Wraps the native New Task delivery callback for `ui/newTask`.
 *
 * The operation takes no arguments and only accepts an authenticated plugin
 * call that began directly from trusted UI input. Background calls stay
 * focus-neutral and are refused. It reuses the menu command path verbatim, so
 * the renderer keeps ownership of blank-task reuse, project draft handling,
 * and composer focus.
 */
export function createUiControlInvoker(deliverNewTask: () => Promise<boolean>): UiNewTaskInvoker {
  return async (input) => {
    if (input.source !== "plugin" || !input.pluginContext?.pluginId?.trim()) {
      throw uiControlError("PERMISSION_DENIED", "ui/newTask requires a trusted plugin context");
    }
    if ((input.args?.length ?? 0) > 0) {
      throw uiControlError("INVALID_PARAMS", "ui/newTask takes no arguments");
    }
    if (input.userGesture !== true) {
      throw uiControlError("PERMISSION_DENIED", "ui/newTask requires a trusted user gesture");
    }
    if (!(await deliverNewTask())) {
      throw uiControlError("HOST_UNAVAILABLE", "ui/newTask could not reach the main window");
    }
    return { ok: true };
  };
}
