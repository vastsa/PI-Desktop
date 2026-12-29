import type { RuntimeState } from "./context";

type SubagentStatusEntry = {
  delegationId?: unknown;
  agentName?: unknown;
  status?: unknown;
  stopRequested?: unknown;
  taskTurnId?: unknown;
};

type ActiveDelegations = Map<string, { turnId: string; agentName: string }>;
const activeByRuntime = new WeakMap<RuntimeState, Map<string, ActiveDelegations>>();
// Sessions with at least one `status: "running"` delegation in the latest
// snapshot, including one already stopping (`stopRequested: true`). This only
// feeds the completion-notification decision; tool authorization keeps reading
// the narrower `activeByRuntime` registry below.
const runningForNotificationByRuntime = new WeakMap<RuntimeState, Set<string>>();

function registryFor(runtimeState: RuntimeState): Map<string, ActiveDelegations> {
  let registry = activeByRuntime.get(runtimeState);
  if (!registry) {
    registry = new Map();
    activeByRuntime.set(runtimeState, registry);
  }
  return registry;
}

function notificationRunningFor(runtimeState: RuntimeState): Set<string> {
  let running = runningForNotificationByRuntime.get(runtimeState);
  if (!running) {
    running = new Set();
    runningForNotificationByRuntime.set(runtimeState, running);
  }
  return running;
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
  const running: ActiveDelegations = new Map();
  let anyRunning = false;
  if (Array.isArray(payload.subagents)) {
    for (const entry of payload.subagents as SubagentStatusEntry[]) {
      if (!entry || entry.status !== "running") continue;
      anyRunning = true;
      if (
        entry.stopRequested !== true &&
        typeof entry.delegationId === "string" && entry.delegationId.trim() &&
        typeof entry.agentName === "string" && entry.agentName.trim() &&
        typeof entry.taskTurnId === "string" &&
        entry.taskTurnId.trim().length > 0
      ) {
        running.set(entry.delegationId, { turnId: entry.taskTurnId, agentName: entry.agentName });
      }
    }
  }
  if (anyRunning) {
    notificationRunningFor(runtimeState).add(sessionId);
  } else {
    runningForNotificationByRuntime.get(runtimeState)?.delete(sessionId);
  }
  if (running.size > 0) {
    registry.set(sessionId, running);
  } else {
    registry.delete(sessionId);
  }
}

/** Clear all tracked background subagents (e.g. on sidecar exit or restart). */
export function clearActiveBackgroundSubagents(runtimeState: RuntimeState): void {
  activeByRuntime.get(runtimeState)?.clear();
  runningForNotificationByRuntime.get(runtimeState)?.clear();
}

/**
 * True only when the live sidecar has registered a currently running background
 * subagent for `(sessionId, turnId)`. Fails closed otherwise.
 */
export function isBackgroundSubagentTurnActive(
  runtimeState: RuntimeState,
  sessionId: string | null | undefined,
  turnId: string | null | undefined,
  delegationId: string | undefined,
  expertRole?: string,
): boolean {
  if (!runtimeState.sidecar || !sessionId || !turnId || !delegationId) return false;
  const active = activeByRuntime.get(runtimeState)?.get(sessionId)?.get(delegationId);
  return active?.turnId === turnId && (expertRole === undefined || active.agentName === expertRole);
}

/** Never derive a plugin caller's role from model-controlled tool arguments. */
export function activeDelegationRole(runtime: RuntimeState, sessionId?: string, turnId?: string, delegationId?: string) {
  if (!runtime.sidecar || !sessionId || !turnId || !delegationId) return undefined;
  const entry = activeByRuntime.get(runtime)?.get(sessionId)?.get(delegationId);
  return entry?.turnId === turnId ? entry.agentName : undefined;
}

/**
 * True when the latest trusted `subagent.statusChanged` snapshot for `sessionId`
 * still contains a `status: "running"` delegation — including one already
 * stopping (`stopRequested: true`) until it actually settles. Feeds the
 * completion-notification decision only; it never grants tool authorization.
 * Read-only, and cleared on sidecar exit or restart.
 */
export function hasActiveBackgroundSubagents(
  runtimeState: RuntimeState,
  sessionId: string | null | undefined,
): boolean {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!id) return false;
  return runningForNotificationByRuntime.get(runtimeState)?.has(id) === true;
}
