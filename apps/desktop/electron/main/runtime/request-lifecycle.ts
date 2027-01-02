import type { AgentEventEnvelope } from "@pi-desktop/shared";
import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";

type Wait = {
  turnId: string;
  active: string[];
  probe: (sessionId: string) => Promise<boolean>;
  timer?: ReturnType<typeof setTimeout>;
  retry?: () => Promise<unknown>;
  settling?: Promise<unknown>;
};

function continuationSource(origin?: TrustedBackgroundContinuation) {
  if (origin?.kind !== "subagent") return origin?.sourceTurnId;
  const source = origin.deliveries[0]?.originTurnId;
  return origin.deliveries.every(item => item.originTurnId === source) ? source : undefined;
}

export function createRequestLifecycle(deps: {
  busy: (sessionId: string) => boolean;
  released: (sessionId: string, turnId: string, cancelledGoals: ReadonlySet<string>) => void;
  log: (error: unknown) => void;
}) {
  const waiting = new Map<string, Wait>();
  const terminals = new Map<string, Map<string, AgentEventEnvelope>>();
  const latestTurn = new Map<string, string>();
  const roots = new Map<string, Map<string, string>>();
  const goalRuns = new Map<string, Map<string, string>>();
  const late = new Map<string, Set<string>>();
  const cancelled = new Map<string, Set<string>>();

  function continuationRoot(sessionId: string, origin?: TrustedBackgroundContinuation) {
    const source = continuationSource(origin);
    if (!source) return undefined;
    const retained = origin?.kind === "subagent" ? undefined : origin?.requestId;
    return roots.get(sessionId)?.get(source) ?? retained ?? source;
  }

  function forget(sessionId: string) {
    clearTimeout(waiting.get(sessionId)?.timer);
    waiting.delete(sessionId);
    latestTurn.delete(sessionId);
    roots.delete(sessionId);
    goalRuns.delete(sessionId);
    late.delete(sessionId);
  }

  function schedule(sessionId: string, wait: Wait) {
    clearTimeout(wait.timer);
    wait.timer = setTimeout(() => void reconcile(sessionId), 2000);
    wait.timer.unref();
  }

  async function reconcile(sessionId: string) {
    const wait = waiting.get(sessionId);
    if (!wait) return;
    if (wait.retry && !deps.busy(sessionId)) {
      try {
        await (wait.settling ??= wait.retry());
        wait.retry = undefined;
      } catch (error) {
        deps.log(error);
        if (waiting.get(sessionId) === wait) schedule(sessionId, wait);
        return;
      } finally {
        wait.settling = undefined;
      }
      if (waiting.get(sessionId) !== wait) return;
    }
    const pending = deps.busy(sessionId) || await wait.probe(sessionId).catch(error => {
      deps.log(error);
      return true;
    });
    if (waiting.get(sessionId) !== wait) return;
    if (pending || deps.busy(sessionId)) return schedule(sessionId, wait);
    const cancelledGoals = new Set<string>();
    for (const [root, runId] of goalRuns.get(sessionId) ?? []) {
      if (cancelled.get(sessionId)?.has(root)) cancelledGoals.add(runId);
    }
    forget(sessionId);
    deps.released(sessionId, wait.turnId, cancelledGoals);
  }

  return {
    continuationRoot,
    bindGoal(sessionId: string, turnId: string, runId: string) {
      const root = roots.get(sessionId)?.get(turnId);
      if (!root) return;
      const runs = goalRuns.get(sessionId) ?? new Map<string, string>();
      runs.set(root, runId);
      goalRuns.set(sessionId, runs);
    },
    goalRunFor(sessionId: string, turnId: string) {
      const root = roots.get(sessionId)?.get(turnId);
      return root && !cancelled.get(sessionId)?.has(root) ? goalRuns.get(sessionId)?.get(root) : undefined;
    },
    ownsPending(sessionId: string, turnId: string, sources: Set<string>) {
      const owners = roots.get(sessionId);
      const root = owners?.get(turnId) ?? turnId;
      return !sources.size || [...sources].some(source => (owners?.get(source) ?? source) === root);
    },
    retrySettlement(sessionId: string, turnId: string, retry: () => Promise<unknown>) {
      const wait = waiting.get(sessionId);
      if (wait?.turnId === turnId) wait.retry = retry;
    },
    settling: (sessionId: string) => !!waiting.get(sessionId)?.retry,
    cancel(sessionId: string) {
      const suppressed = cancelled.get(sessionId) ?? new Set<string>();
      for (const id of roots.get(sessionId)?.keys() ?? []) suppressed.add(id);
      cancelled.set(sessionId, suppressed);
    },
    assertAdmission(sessionId: string, origin?: TrustedBackgroundContinuation) {
      const suppressed = cancelled.get(sessionId);
      const blocked = origin?.kind === "subagent"
        ? origin.deliveries.some(item => item.originTurnId && suppressed?.has(item.originTurnId))
        : origin?.sourceTurnId && suppressed?.has(origin.sourceTurnId);
      if (blocked) {
        throw Object.assign(new Error("Background delivery cancelled"), { errorCode: "PERMISSION_DENIED" });
      }
      if (waiting.get(sessionId)?.retry) {
        throw Object.assign(new Error("Source settlement pending"), { errorCode: "AGENT_BUSY" });
      }
    },
    bind(sessionId: string, turnId: string, origin?: TrustedBackgroundContinuation, requestId = continuationRoot(sessionId, origin)) {
      const previous = waiting.get(sessionId);
      latestTurn.set(sessionId, turnId);
      const owners = roots.get(sessionId) ?? new Map<string, string>();
      const source = continuationSource(origin);
      const root = requestId ?? turnId;
      if (origin && (!source || !owners.has(source))) {
        const suppressed = late.get(sessionId) ?? new Set<string>();
        suppressed.add(root);
        late.set(sessionId, suppressed);
      }
      owners.set(turnId, root);
      roots.set(sessionId, owners);
      if (previous) {
        clearTimeout(previous.timer);
        waiting.set(sessionId, { turnId, probe: previous.probe, active: [...new Set([...previous.active, root, turnId])] });
      }
      return root;
    },
    canAnnounce(sessionId: string, turnId: string) {
      const root = roots.get(sessionId)?.get(turnId) ?? turnId;
      return !late.get(sessionId)?.has(root) && !cancelled.get(sessionId)?.has(root);
    },
    waiting: (sessionId: string) => waiting.has(sessionId),
    activity: () => Object.fromEntries([...waiting].map(([id, wait]) => [id, wait.active])),
    active: (sessionId: string) => waiting.get(sessionId)?.active,
    project(envelope: AgentEventEnvelope) {
      const starts = envelope.event.type === "agent_start" || envelope.event.type === "turn_start";
      const active = starts && waiting.get(envelope.sessionId)?.active;
      return active ? { ...envelope, requestTurnIds: active } : envelope;
    },
    defer(envelope: AgentEventEnvelope) {
      if (!envelope.turnId || envelope.parentToolCallId ||
          (envelope.event.type !== "agent_end" && envelope.event.type !== "error")) return false;
      const turns = terminals.get(envelope.sessionId) ?? new Map<string, AgentEventEnvelope>();
      if (!turns.has(envelope.turnId)) turns.set(envelope.turnId, envelope);
      terminals.set(envelope.sessionId, turns);
      return true;
    },
    settle(sessionId: string, turnId: string, pending: boolean, probe?: Wait["probe"], sources?: Set<string>) {
      const turns = terminals.get(sessionId);
      const terminal = turns?.get(turnId);
      turns?.delete(turnId);
      if (!turns?.size) terminals.delete(sessionId);
      // An older finalizer may consume its event, never a newer turn's wait.
      const owner = latestTurn.get(sessionId);
      if (owner && owner !== turnId) {
        return terminal ? { ...terminal, requestPending: pending } : undefined;
      }
      clearTimeout(waiting.get(sessionId)?.timer);
      waiting.delete(sessionId);
      if (!pending) forget(sessionId);
      if (pending && probe) {
        const ids = sources?.size ? [...sources] : [turnId];
        const active = [...new Set(ids.flatMap(id => [roots.get(sessionId)?.get(id) ?? id, id]))];
        const wait = { turnId, probe, active };
        waiting.set(sessionId, wait);
        schedule(sessionId, wait);
      }
      return terminal ? { ...terminal, requestPending: pending, requestTurnIds: waiting.get(sessionId)?.active } : undefined;
    },
    reconcile,
    forget(sessionId: string) {
      forget(sessionId);
      terminals.delete(sessionId);
      cancelled.delete(sessionId);
    },
    dispose() {
      for (const sessionId of waiting.keys()) forget(sessionId);
      terminals.clear();
      latestTurn.clear();
      roots.clear();
      goalRuns.clear();
      late.clear();
      cancelled.clear();
    },
  };
}
