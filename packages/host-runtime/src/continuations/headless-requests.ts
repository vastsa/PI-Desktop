import { TRUSTED_BACKGROUND_CONTINUATION, type Principal, type TrustedBackgroundContinuation, type TurnStartRequest } from "@pi-desktop/agent-host";
import type { AgentEventEnvelope, RacpRequestSnapshot } from "@pi-desktop/shared";
import type { TurnEndedInfo } from "../runtime-service.js";
import { createRequestLifecycle } from "./request-lifecycle.js";

type Sources = { bash: Set<string>; delegates: Set<string> };
type Root = {
  snapshot: RacpRequestSnapshot;
  principal: Principal;
  durableId: string;
  delegate: boolean;
};
type Dependencies = {
  read: (sessionId: string) => Promise<Sources>;
  busy: (sessionId: string) => boolean;
  kick: (sessionId: string) => void;
  log: (error: unknown) => void;
};

function live(root: Root) {
  return ["waiting_background", "settling", "running"].includes(root.snapshot.status);
}

/** Logical ownership is a live capability. No transcript or RACP field can
 * recreate it. Multiple physical turns can refer to the same root. */
export function createHeadlessRequests(deps: Dependencies) {
  const turns = new Map<string, Map<string, Root>>();
  const settling = new Set<string>();
  const generation = new Map<string, number>();
  const lifecycle = createRequestLifecycle({ ...deps, released: deps.kick });
  let disposed = false;
  let recoveringSidecar = false;

  function end(root: Root, status: RacpRequestSnapshot["status"], errorCode?: string) {
    if (!live(root)) return;
    root.snapshot.status = status;
    delete root.snapshot.activeTurnId;
    if (errorCode) root.snapshot.errorCode = errorCode;
  }

  function interrupt(sessionId: string, code: string, delegatesOnly = false) {
    for (const root of turns.get(sessionId)?.values() ?? []) {
      if (!delegatesOnly || root.delegate || root.snapshot.status !== "waiting_background") end(root, "interrupted", code);
    }
  }

  function owner(sessionId: string, origin: TrustedBackgroundContinuation) {
    const source = origin.kind === "subagent" ? origin.deliveries[0]?.originTurnId : origin.sourceTurnId;
    const root = source && turns.get(sessionId)?.get(source);
    if (!root || !live(root) || disposed ||
        (origin.kind === "subagent" && origin.deliveries.some(item => item.originTurnId !== source))) {
      throw Object.assign(new Error("No live continuation authority"), { errorCode: "PERMISSION_DENIED" });
    }
    return root;
  }

  async function refresh(sessionId: string, current?: Root) {
    const map = turns.get(sessionId);
    const epoch = generation.get(sessionId);
    const pending = new Set<string>();
    if (!map || disposed || ![...map.values()].some(live)) return pending;
    // The supervisor owns the restart budget. A missing sidecar says
    // nothing about a finite Bash task still owned by this host-core.
    const retained = () => new Set([...map.values()]
      .filter(root => root.snapshot.status === "waiting_background" && !root.delegate)
      .map(root => root.durableId));
    for (let attempt = 0; attempt < 5; attempt++) {
      if (recoveringSidecar) return retained();
      try {
        const { bash, delegates } = await deps.read(sessionId);
        if (disposed || generation.get(sessionId) !== epoch || map !== turns.get(sessionId) || (!current && deps.busy(sessionId))) return pending;
        if (recoveringSidecar) return retained();
        if ([...bash, ...delegates].some(id => !map.has(id))) {
          throw new Error("Background source has no live request mapping");
        }
        const waiting = new Set<Root>();
        const delegated = new Set<Root>();
        for (const source of [...bash, ...delegates]) {
          const root = map.get(source);
          if (!root || !live(root)) continue;
          waiting.add(root);
          if (delegates.has(source)) delegated.add(root);
          pending.add(source);
        }
        for (const root of new Set(map.values())) {
          if (!live(root) || (root !== current && root.snapshot.status !== "waiting_background")) continue;
          root.delegate = delegated.has(root);
          if (!waiting.has(root)) end(root, "completed");
          else {
            root.snapshot.status = "waiting_background";
            delete root.snapshot.activeTurnId;
          }
        }
        return pending;
      } catch (error) {
        deps.log(error);
        if (disposed || epoch !== generation.get(sessionId)) return pending;
        if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 150 * 2 ** attempt));
      }
    }
    if (recoveringSidecar) return retained();
    if (!disposed && map === turns.get(sessionId)) interrupt(sessionId, "BACKGROUND_SNAPSHOT_UNAVAILABLE");
    return pending;
  }

  return {
    settling: (id: string) => settling.has(id),
    waiting: lifecycle.waiting,
    defer: lifecycle.defer,
    principal: (id: string, origin: TrustedBackgroundContinuation) => owner(id, origin).principal,
    snapshot(sessionId: string, turnId: string) {
      const value = turns.get(sessionId)?.get(turnId)?.snapshot;
      return value && { ...value };
    },
    bind(sessionId: string, turnId: string, request: TurnStartRequest) {
      const origin = request[TRUSTED_BACKGROUND_CONTINUATION];
      generation.set(sessionId, (generation.get(sessionId) ?? 0) + 1);
      const requestId = request.publicTurnId ?? turnId;
      const root: Root = origin ? owner(sessionId, origin) : {
        durableId: turnId, principal: request.principal, delegate: false,
        snapshot: { sessionId, requestId, status: "running" },
      };
      root.snapshot.status = "running";
      root.snapshot.activeTurnId = requestId;
      const map = turns.get(sessionId) ?? new Map<string, Root>();
      map.set(requestId, root);
      map.set(turnId, root);
      turns.set(sessionId, map);
      if (map.size > 512) {
        for (const [id, row] of map) {
          if (map.size <= 384) break;
          if (!live(row)) map.delete(id);
        }
      }
      return lifecycle.bind(sessionId, turnId, origin, root.durableId);
    },
    unconfirmed(sessionId: string, turnId: string) {
      const root = turns.get(sessionId)?.get(turnId);
      if (root) end(root, "interrupted", "PROMPT_RECEIPT_UNKNOWN");
    },
    forget(sessionId: string) {
      lifecycle.forget(sessionId);
      turns.delete(sessionId);
      generation.delete(sessionId);
    },
    failed(sessionId: string, source?: string) {
      const root = source && turns.get(sessionId)?.get(source);
      if (root) end(root, "interrupted", "BACKGROUND_DELIVERY_FAILED");
    },
    async finish(info: TurnEndedInfo): Promise<AgentEventEnvelope | undefined> {
      const { sessionId, turnId, reason, settled } = info;
      settling.add(sessionId);
      try {
        const root = turns.get(sessionId)?.get(turnId);
        if (root && live(root)) {
          if (!settled || reason === "aborted") end(root, "interrupted", info.errorCode ?? (settled ? "TURN_ABORTED" : "TURN_NOT_SETTLED"));
          else if (reason === "error" && !info.reportNotDispatched) end(root, "failed", info.errorCode);
          else root.snapshot.status = "settling";
        }
        const sources = await refresh(sessionId, root);
        if (disposed) return;
        return lifecycle.settle(sessionId, turnId, sources.size > 0,
          async id => (await refresh(id)).size > 0, sources);
      } finally { settling.delete(sessionId); }
    },
    reconcile: lifecycle.reconcile,
    sidecarReady() {
      recoveringSidecar = false;
      for (const id of turns.keys()) if (lifecycle.waiting(id)) void lifecycle.reconcile(id);
    },
    lost(kind: "host" | "sidecar", fatal = false) {
      if (kind === "sidecar") recoveringSidecar = !fatal;
      for (const id of turns.keys()) {
        interrupt(id, kind === "host" ? "HOST_CORE_LOST" : "SIDECAR_LOST", kind === "sidecar" && !fatal);
        if (fatal && lifecycle.waiting(id)) void lifecycle.reconcile(id);
      }
    },
    dispose() {
      disposed = true;
      lifecycle.dispose();
      generation.clear();
      turns.clear();
    },
  };
}

export type HeadlessRequests = ReturnType<typeof createHeadlessRequests>;
