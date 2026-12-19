/**
 * Declarative Business Confirmation Broker (`requestConfirmation` & 256-loop guard, D6).
 *
 * Strictly separate from system permission approvals (`tool_permission_request`)
 * and Plan approval (`plans.*`).
 * - Persists every pending confirmation in Host SQLite (`expert_confirmations`)
 *   so app restart reliably marks it `interrupted` (grayed out, non-clickable).
 * - Blocks Steer (`hasPendingConfirmation`) while awaiting user action.
 * - Cancels immediately on User Stop (Abort) or sidecar exit.
 * - Enforces at-most-once resolution.
 */
import type {
  AgentEventEnvelope,
  ExpertConfirmationAction,
  ExpertConfirmationRequest,
  ExpertConfirmationResolution,
} from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";

export type RequestConfirmationInput = {
  sessionId: string;
  turnId: string;
  checkId: string;
  pluginId: string;
  expertId: string;
  expertLabel: string;
  expertVersion: string;
  kind?: "expert_confirmation" | "revision_loop_guard";
  title: string;
  summary: string;
  previewFilePath?: string;
  actions: ExpertConfirmationAction[];
  signal?: AbortSignal;
};

export type ConfirmationResolutionReply =
  | { status: "resolved"; confirmationId: string; actionId: string; note?: string }
  | { status: "cancelled"; confirmationId: string };

type PendingEntry = {
  confirmationId: string;
  sessionId: string;
  turnId: string;
  resolve: (reply: ConfirmationResolutionReply) => void;
  cleanupAbort?: () => void;
};

export type ExpertConfirmationBrokerDeps = {
  getHost: () => HostProcess | null;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
};

export function createExpertConfirmationBroker(deps: ExpertConfirmationBrokerDeps) {
  const pendingById = new Map<string, PendingEntry>();
  const pendingIdBySession = new Map<string, string>();

  function hasPendingConfirmation(sessionId: string): boolean {
    return pendingIdBySession.has(sessionId);
  }

  function removePending(confirmationId: string): PendingEntry | undefined {
    const entry = pendingById.get(confirmationId);
    if (!entry) return undefined;
    pendingById.delete(confirmationId);
    if (pendingIdBySession.get(entry.sessionId) === confirmationId) {
      pendingIdBySession.delete(entry.sessionId);
    }
    entry.cleanupAbort?.();
    return entry;
  }

  async function requestConfirmation(
    input: RequestConfirmationInput,
  ): Promise<ConfirmationResolutionReply> {
    if (input.signal?.aborted) {
      return { status: "cancelled", confirmationId: "" };
    }
    const host = deps.getHost();
    if (!host) {
      throw Object.assign(new Error("Host unavailable for expert confirmation"), {
        errorCode: "HOST_UNAVAILABLE",
      });
    }

    // Cancel any stale pending confirmation for this session before opening a new one.
    if (pendingIdBySession.has(input.sessionId)) {
      await cancelForSession(input.sessionId);
    }

    const created = await host.call<{ confirmation: ExpertConfirmationRequest }>(
      "experts.confirmations.create",
      {
        sessionId: input.sessionId,
        turnId: input.turnId,
        checkId: input.checkId,
        pluginId: input.pluginId,
        expertId: input.expertId,
        expertLabel: input.expertLabel,
        expertVersion: input.expertVersion,
        kind: input.kind ?? "expert_confirmation",
        title: input.title,
        summary: input.summary,
        ...(input.previewFilePath ? { previewFilePath: input.previewFilePath } : {}),
        actions: input.actions,
      },
    );
    const record = created.confirmation;

    deps.emitAgentEvent({
      sessionId: input.sessionId,
      turnId: input.turnId,
      ts: Date.now(),
      event: {
        type: "expert_confirmation_request",
        request: record,
      },
    });

    return new Promise<ConfirmationResolutionReply>((resolve) => {
      const entry: PendingEntry = {
        confirmationId: record.confirmationId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        resolve,
      };
      if (input.signal) {
        const onAbort = () => {
          void cancelForSession(input.sessionId);
        };
        input.signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => input.signal?.removeEventListener("abort", onAbort);
      }
      pendingById.set(record.confirmationId, entry);
      pendingIdBySession.set(input.sessionId, record.confirmationId);
    });
  }

  async function resolveConfirmation(
    req: ExpertConfirmationResolution,
  ): Promise<ExpertConfirmationRequest> {
    const host = deps.getHost();
    if (!host) {
      throw Object.assign(new Error("Host unavailable"), { errorCode: "HOST_UNAVAILABLE" });
    }
    const result = await host.call<{ confirmation: ExpertConfirmationRequest }>(
      "experts.confirmations.resolve",
      {
        confirmationId: req.confirmationId,
        sessionId: req.sessionId,
        actionId: req.actionId,
        ...(req.note !== undefined ? { note: req.note } : {}),
      },
    );
    const record = result.confirmation;
    const entry = removePending(record.confirmationId);

    deps.emitAgentEvent({
      sessionId: record.sessionId,
      turnId: record.turnId,
      ts: Date.now(),
      event: {
        type: "expert_confirmation_resolved",
        confirmationId: record.confirmationId,
        status: "resolved",
        ...(record.selectedActionId ? { actionId: record.selectedActionId } : {}),
        ...(record.note !== undefined ? { note: record.note } : {}),
      },
    });

    entry?.resolve({
      status: "resolved",
      confirmationId: record.confirmationId,
      actionId: req.actionId,
      ...(req.note !== undefined ? { note: req.note } : {}),
    });

    return record;
  }

  async function cancelForSession(sessionId: string): Promise<void> {
    const host = deps.getHost();
    const activeId = pendingIdBySession.get(sessionId);
    const entry = activeId ? removePending(activeId) : undefined;

    if (host) {
      await host
        .call("experts.confirmations.cancel", { sessionId })
        .catch(() => undefined);
    }

    if (entry) {
      deps.emitAgentEvent({
        sessionId: entry.sessionId,
        turnId: entry.turnId,
        ts: Date.now(),
        event: {
          type: "expert_confirmation_resolved",
          confirmationId: entry.confirmationId,
          status: "cancelled",
        },
      });
      entry.resolve({ status: "cancelled", confirmationId: entry.confirmationId });
    }
  }

  async function listForSession(sessionId: string): Promise<ExpertConfirmationRequest[]> {
    const host = deps.getHost();
    if (!host) return [];
    const res = await host.call<{ confirmations?: ExpertConfirmationRequest[] }>(
      "experts.confirmations.list",
      { sessionId },
    );
    return res.confirmations ?? [];
  }

  function dispose(): void {
    for (const [id, entry] of [...pendingById.entries()]) {
      removePending(id);
      entry.resolve({ status: "cancelled", confirmationId: id });
    }
  }

  return {
    hasPendingConfirmation,
    requestConfirmation,
    resolveConfirmation,
    cancelForSession,
    listForSession,
    dispose,
  };
}

export type ExpertConfirmationBroker = ReturnType<typeof createExpertConfirmationBroker>;
