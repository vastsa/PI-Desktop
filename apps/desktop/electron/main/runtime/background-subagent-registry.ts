import type { RuntimeState } from "./context";

type SubagentStatusEntry = {
  status?: unknown;
  taskTurnId?: unknown;
};

const activeTurnsByRuntime = new WeakMap<RuntimeState, Map<string, Set<string>>>();

function registryFor(runtimeState: RuntimeState): Map<string, Set<string>> {
  let registry = activeTurnsByRuntime.get(runtimeState);
  if (!registry) {
    registry = new Map();
    activeTurnsByRuntime.set(runtimeState, registry);
  }
  return registry;
}

/**
 * Record the authoritative set of running background subagent origin turns for
 * a session from a trusted live sidecar `subagent.statusChanged` notification.
 */
export function recordActiveBackgroundSubagents(
  runtimeState: RuntimeState,
  params: unknown,
): void {
  if (!params || typeof params !== "object") return;
  const payload = params as { sessionId?: unknown; subagents?: unknown };
  const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
  if (!sessionId) return;
  const registry = registryFor(runtimeState);
  const runningTurns = new Set<string>();
  if (Array.isArray(payload.subagents)) {
    for (const entry of payload.subagents as SubagentStatusEntry[]) {
      if (
        entry &&
        entry.status === "running" &&
        typeof entry.taskTurnId === "string" &&
        entry.taskTurnId.trim().length > 0
      ) {
        runningTurns.add(entry.taskTurnId.trim());
      }
    }
  }
  if (runningTurns.size > 0) {
    registry.set(sessionId, runningTurns);
  } else {
    registry.delete(sessionId);
  }
}

/** Clear all tracked background subagents (e.g. on sidecar exit or restart). */
export function clearActiveBackgroundSubagents(runtimeState: RuntimeState): void {
  activeTurnsByRuntime.get(runtimeState)?.clear();
}

/**
 * True only when the live sidecar has registered a currently running background
 * subagent for `(sessionId, turnId)`. Fails closed otherwise.
 */
export function isBackgroundSubagentTurnActive(
  runtimeState: RuntimeState,
  sessionId: string | null | undefined,
  turnId: string | null | undefined,
): boolean {
  if (!runtimeState.sidecar || !sessionId || !turnId) return false;
  return activeTurnsByRuntime.get(runtimeState)?.get(sessionId)?.has(turnId) === true;
}
