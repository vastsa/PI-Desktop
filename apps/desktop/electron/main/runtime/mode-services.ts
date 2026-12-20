/**
 * Composition of the mode definition catalog and the mode run coordinator
 * (ADR mode-definitions). Kept out of `index.ts` so the entry stays wiring.
 */
import { IPC, type ModeCatalog } from "@pi-desktop/shared";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { HostProcess } from "../host-process";
import { isBuiltinId } from "./mode-builtin-overrides";
import { createModeCatalogService, type ModeCatalogService } from "./mode-catalog";
import { createModeRunCoordinator, type ModeRunCoordinator } from "./mode-runs";

export type ModeServices = {
  catalog: ModeCatalogService;
  runs: ModeRunCoordinator;
  assertQueuedModeAvailable: (id: string, kind: "ordinary" | "goal" | "interlude") => Promise<void>;
};

export function createModeServices(deps: {
  getHost: () => HostProcess | null;
  waitForTurnSettlement: (sessionId: string, turnId: string, signal?: AbortSignal) => Promise<void>;
  getAgentHostBridge: () => AgentHostBridge | null;
  getSidecar: () => { call<T = unknown>(method: string, params?: unknown): Promise<T> } | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
  logger: { app: (...args: any[]) => void };
  isQuitting: () => boolean;
  hasPendingBackgroundWork?: (sessionId: string) => Promise<boolean>;
}): ModeServices {
  const catalog = createModeCatalogService({
    composedBuiltins: true,
    logger: deps.logger,
    onChanged: (next: ModeCatalog) => deps.sendToRenderer(IPC.event.modesCatalogChanged, next),
  });
  const runs = createModeRunCoordinator({
    getHost: deps.getHost,
    waitForTurnSettlement: deps.waitForTurnSettlement,
    catalog,
    startContinuation: async (sessionId, origin, content, afterQueuedInterlude, resumeAfterSingle) => {
      const bridge = deps.getAgentHostBridge();
      if (!bridge) throw Object.assign(new Error("agent host unavailable"), { errorCode: "AGENT_UNAVAILABLE" });
      return bridge.startModeContinuation(sessionId, origin, content, afterQueuedInterlude, undefined, resumeAfterSingle);
    },
    onContinuationExhausted: ({ sessionId, modeId }) => {
      const notify = (title?: string) => deps.sendToRenderer(IPC.event.toast, {
        kind: "modeContinuationExhausted", session: title?.trim() || sessionId, mode: modeId,
      });
      const host = deps.getHost();
      if (!host) return notify();
      void host.call<{ session?: { title?: string } }>("session.getMetadata", { id: sessionId })
        .then(({ session }) => notify(session?.title), () => notify());
    },
    wakeQueue: (sessionId) => deps.getAgentHostBridge()?.agentHost.kick(sessionId, true),
    abortTurn: async (sessionId, turnId) => {
      const bridge = deps.getAgentHostBridge();
      if (!bridge) throw new Error("agent host unavailable");
      // Mode claims, like collaboration receipts, hold durable IDs, not queue IDs.
      if (await bridge.interruptSessionMessage(sessionId, turnId)) return true;
      // Main may have finalized in a failed abort's finally block. The sidecar
      // independently checks this exact turn ID before cancelling anything.
      const sidecar = deps.getSidecar();
      if (!sidecar) return false;
      const reply = await sidecar.call<{ ok: boolean }>("agent.abort", { sessionId, turnId });
      return reply.ok && sidecar === deps.getSidecar();
    },
    interruptedTurnIdle: async (sessionId) => {
      const sidecar = deps.getSidecar();
      if (!sidecar) return false;
      const { status } = await sidecar.call<{ status: { isRunning: boolean } }>("agent.getStatus", { sessionId });
      return sidecar === deps.getSidecar() && status.isRunning === false;
    },
    notifyTurn: async (sessionId, turnId, notice) => {
      const sidecar = deps.getSidecar();
      if (!sidecar) return;
      await sidecar.call("agent.modeTurnNotice", { sessionId, turnId, ...notice });
    },
    logger: deps.logger,
    isQuitting: deps.isQuitting,
    hasPendingBackgroundWork: deps.hasPendingBackgroundWork,
  });
  return {
    catalog, runs,
    async assertQueuedModeAvailable(id, kind) {
      // An interlude uses no editable recipe or tools. The frozen workflow
      // remains independent of the current Composer selection.
      if (kind === "interlude") return catalog.assertAvailability(id);
      // snapshotFor resolves a built-in directly from disk; custom IDs need discovery.
      if (!isBuiltinId(id)) await catalog.refresh();
      await catalog.snapshotFor(id);
    },
  };
}
