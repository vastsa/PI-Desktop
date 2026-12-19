/**
 * Declarative Business Confirmation Broker (`requestConfirmation` & 256-loop guard, D6).
 *
 * Strictly separate from system permission approvals (`tool_permission_request`)
 * and Plan approval (`plans.*`).
 * - Persists every pending confirmation in Host SQLite (`expert_confirmations`)
 *   so app restart reliably marks it `interrupted` (grayed out, non-clickable).
 * - Blocks Steer (`hasPendingConfirmation`) synchronously BEFORE awaiting DB create.
 * - Cancels immediately on User Stop (Abort), sidecar exit, or plugin eviction.
 * - Enforces at-most-once resolution using DB-validated `selectedActionId` & `note`.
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

type CreatingSentinel = {
  cancelled: boolean;
  turnId: string;
};

export type ExpertConfirmationBrokerDeps = {
  getHost: () => HostProcess | null;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
};

export function createExpertConfirmationBroker(deps: ExpertConfirmationBrokerDeps) {
  const pendingById = new Map<string, PendingEntry>();
  const pendingIdBySession = new Map<string, string>();
  const creatingBySession = new Map<string, CreatingSentinel>();

  function hasPendingConfirmation(sessionId: string): boolean {
    return pendingIdBySession.has(sessionId) || creatingBySession.has(sessionId);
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
    if (pendingIdBySession.has(input.sessionId) || creatingBySession.has(input.sessionId)) {
      await cancelForSession(input.sessionId);
    }

    // Install synchronous per-session pending sentinel BEFORE awaiting DB create
    // so concurrent Steer is blocked immediately and concurrent cancel/abort is observed.
    const sentinel: CreatingSentinel = { cancelled: false, turnId: input.turnId };
    creatingBySession.set(input.sessionId, sentinel);
    const onPreCreateAbort = () => {
      sentinel.cancelled = true;
    };
    input.signal?.addEventListener("abort", onPreCreateAbort, { once: true });

    let record: ExpertConfirmationRequest;
    try {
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
      record = created.confirmation;
    } finally {
      input.signal?.removeEventListener("abort", onPreCreateAbort);
      if (creatingBySession.get(input.sessionId) === sentinel) {
        creatingBySession.delete(input.sessionId);
      }
    }

    if (sentinel.cancelled || input.signal?.aborted) {
      await host
        .call("experts.confirmations.cancel", { sessionId: input.sessionId })
        .catch(() => undefined);
      deps.emitAgentEvent({
        sessionId: input.sessionId,
        turnId: input.turnId,
        ts: Date.now(),
        event: {
          type: "expert_confirmation_resolved",
          confirmationId: record.confirmationId,
          status: "cancelled",
        },
      });
      return { status: "cancelled", confirmationId: record.confirmationId };
    }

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
          void cancelForSession(input.sessionId, record.confirmationId);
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
    const validatedActionId =
      typeof record.selectedActionId === "string" && record.selectedActionId
        ? record.selectedActionId
        : "";

    deps.emitAgentEvent({
      sessionId: record.sessionId,
      turnId: record.turnId,
      ts: Date.now(),
      event: {
        type: "expert_confirmation_resolved",
        confirmationId: record.confirmationId,
        status: "resolved",
        ...(validatedActionId ? { actionId: validatedActionId } : {}),
        ...(record.note !== undefined ? { note: record.note } : {}),
      },
    });

    entry?.resolve({
      status: "resolved",
      confirmationId: record.confirmationId,
      actionId: validatedActionId,
      ...(record.note !== undefined ? { note: record.note } : {}),
    });

    return record;
  }

  async function cancelForSession(sessionId: string, confirmationId?: string): Promise<void> {
    const host = deps.getHost();
    const targetId = confirmationId?.trim() || undefined;
    const activeId = pendingIdBySession.get(sessionId);

    // If a specific confirmationId was named, never cancel a different newer confirmation.
    if (targetId) {
      if (activeId && activeId !== targetId) return;
      if (!activeId && creatingBySession.has(sessionId)) return;
    } else {
      const sentinel = creatingBySession.get(sessionId);
      if (sentinel) sentinel.cancelled = true;
    }

    const entry = activeId ? removePending(activeId) : undefined;

    if (host) {
      await host
        .call("experts.confirmations.cancel", {
          sessionId,
          ...(targetId ? { confirmationId: targetId } : {}),
        })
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
    for (const sentinel of creatingBySession.values()) {
      sentinel.cancelled = true;
    }
    creatingBySession.clear();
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
