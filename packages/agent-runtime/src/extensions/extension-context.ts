import type { TrustedExtensionBridge } from "./runner.js";
import { sessionReader } from "./context-strategy.js";

/** Only expose the invocation-bound facade, never the underlying host bridge. */
export function createExtensionContext(
  bridge: TrustedExtensionBridge,
  extensionId: string,
  signal: AbortSignal,
  ui: Record<string, unknown>,
  shutdown: () => unknown,
) {
  return {
    signal,
    ui,
    hasUI: true,
    cwd: bridge.cwd,
    sessionManager: sessionReader(bridge),
    sessionStorage: bridge.sessionStorage?.(extensionId, signal),
    modelRegistry: bridge.modelRegistry ?? {},
    get model() { return bridge.getModel(); },
    isIdle: () => bridge.isIdle(),
    abort: () => bridge.abort(),
    hasPendingMessages: () => bridge.hasPendingMessages(),
    shutdown,
    getContextUsage: () => bridge.getContextUsage(),
    compact: (options?: { customInstructions?: string }) => bridge.compact(options),
    getSystemPrompt: () => bridge.getSystemPrompt(),
  };
}
