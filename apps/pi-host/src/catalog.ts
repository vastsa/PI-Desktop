import type { AgentHost } from "@pi-desktop/agent-host";
import { createLanWorkspace, listPendingToolRequests, type HeadlessLaunchResolver, type HostRpc, type LanOrganizationStore, type RuntimeService } from "@pi-desktop/host-runtime";
import type { ModelInfo } from "@pi-desktop/shared";

const MAX_PENDING = 50;

/** The session catalog Desktop shows, over this Host's own runtime. */
export function createPiHostCatalog({ getHost, agentHost, runtime, launch, organization, changed, log }: {
  getHost: () => HostRpc | null;
  agentHost: AgentHost;
  runtime: Pick<RuntimeService, "liveTurns" | "isTurnDispatchable">;
  launch: Pick<HeadlessLaunchResolver, "modelTarget">;
  organization: LanOrganizationStore;
  /** Tell every client that a project, or one conversation, looks different. */
  changed(sessionId?: string): void;
  log(level: "warn", message: string): void;
}) {
  const call = <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const host = getHost();
    if (!host) throw Object.assign(new Error("host-core is not running"), { errorCode: "HOST_UNAVAILABLE" });
    return host.call<T>(method, params);
  };
  /** Model and reasoning choices of one conversation are written one after another. */
  const tails = new Map<string, Promise<void>>();
  const bridge = {
    agentHost,
    queue: {
      list: (sessionId: string) => agentHost.queueEntries(sessionId).map(({ turn, content, attachments }) => ({ id: turn.id, content, ...(attachments ? { attachments } : {}) })),
    },
    async pendingInteractiveRequests(sessionId: string) {
      return {
        asks: agentHost.pendingInputRequests(sessionId).slice(0, MAX_PENDING).map(({ original }) => original),
        permissions: (await listPendingToolRequests(getHost, sessionId)).slice(0, MAX_PENDING),
      };
    },
  };
  return createLanWorkspace({
    log, organization,
    getHost, getBridge: () => bridge,
    channels: { sessionConfigure: "session.configure", sessionRename: "session.rename", projectGroupRename: "project.group.rename" },
    invoke(method, args) {
      if (method === "session.configure") return call(method, { id: args[0], ...(args[1] as object) });
      if (method === "session.rename") return call(method, { id: args[0], title: args[1] });
      return call(method, args[0] as Record<string, unknown>);
    },
    async acquireSessionOperation(sessionId) {
      const before = tails.get(sessionId) ?? Promise.resolve();
      let release!: () => void;
      const own = new Promise<void>((resolve) => { release = resolve; });
      const tail = before.then(() => own);
      tails.set(sessionId, tail);
      await before;
      return () => {
        release();
        if (tails.get(sessionId) === tail) tails.delete(sessionId);
      };
    },
    readCachedModels: async (providerId) => (await call<{ models?: ModelInfo[] }>("providers.listModels", { providerId })).models ?? [],
    readThinkingTarget: (session) => launch.modelTarget(session),
    activeTurns: runtime.liveTurns,
    isTurnDispatchable: (sessionId, turnId) => runtime.isTurnDispatchable(sessionId, turnId),
    notifyDesktop: changed,
  });
}
