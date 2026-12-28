import type { McpControlInvokeInput, McpControlOperation } from "./mcp-control";
import { settleWithAbort } from "./menu-command-delivery";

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

/**
 * The plugin panel bridge answers within 30 s; this wait stays shorter so a
 * stalled or reloading main window fails the plugin call before the panel
 * gives up on it, and the abandoned delivery can never resume later.
 */
export const UI_NEW_TASK_TIMEOUT_MS = 10_000;

export type UiNewTaskDeliverOptions = { signal?: AbortSignal };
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
 * and composer focus. Waiting for the main window is bounded and cancellable:
 * a timeout or cancellation fails the call and stops the lifecycle before it
 * restores, shows, focuses, or sends anything.
 */
export function createUiControlInvoker(
  deliverNewTask: (options?: UiNewTaskDeliverOptions) => Promise<boolean>,
  options?: { timeoutMs?: number },
): UiNewTaskInvoker {
  const timeoutMs = options?.timeoutMs ?? UI_NEW_TASK_TIMEOUT_MS;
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
    const controller = new AbortController();
    const timedOut = uiControlError(
      "TIMEOUT",
      "ui/newTask timed out waiting for the main window",
    );
    const timer = setTimeout(() => controller.abort(timedOut), timeoutMs);
    const signal = input.signal
      ? AbortSignal.any([input.signal, controller.signal])
      : controller.signal;
    try {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : timedOut;
      }
      const delivery = await settleWithAbort(deliverNewTask({ signal }), signal);
      if (delivery.status === "aborted") {
        throw signal.reason instanceof Error ? signal.reason : timedOut;
      }
      if (delivery.status === "rejected") throw delivery.error;
      if (!delivery.value) {
        throw uiControlError("HOST_UNAVAILABLE", "ui/newTask could not reach the main window");
      }
      return { ok: true };
    } finally {
      clearTimeout(timer);
    }
  };
}
