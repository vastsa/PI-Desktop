import type { SubagentDeliveryItem } from "@pi-desktop/shared";
import type { ScheduledDelegation, SubagentScheduler } from "./subagent-scheduler.js";

function validCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validDeliveryError(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object") return false;
  const error = value as Record<string, unknown>;
  return typeof error.message === "string" && error.message.length <= 512 &&
    (error.code === undefined || typeof error.code === "string") &&
    (error.resumeId === undefined || typeof error.resumeId === "string") &&
    (error.charactersProduced === undefined || validCount(error.charactersProduced));
}

function isSubagentDeliveryItem(value: unknown): value is SubagentDeliveryItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.delegationId === "string" &&
    item.delegationId.length > 0 &&
    typeof item.agentName === "string" &&
    typeof item.status === "string" && ["completed", "failed", "stopped", "aborted", "timed_out"].includes(item.status) &&
    typeof item.report === "string" &&
    (item.reportKind === undefined || item.reportKind === "final" || item.reportKind === "partial" || item.reportKind === "diagnostic") &&
    validDeliveryError(item.error) &&
    validCount(item.turns) && validCount(item.toolCalls) && validCount(item.durationMs) &&
    (item.modelId === undefined || typeof item.modelId === "string") &&
    (item.parentToolCallId === undefined || typeof item.parentToolCallId === "string") &&
    (item.originTurnId === undefined || typeof item.originTurnId === "string")
  );
}

/** Sidecar-wide dispatch guard: every agent.* RPC is offered to the scheduler handler first. */
export async function dispatchSubagentSchedulerRpc<T extends ScheduledDelegation>(
  method: string,
  params: Record<string, unknown>,
  scheduler: SubagentScheduler<T>,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  if (!method.startsWith("agent.")) return { handled: false };
  return handleSubagentSchedulerRpc(method, params, scheduler);
}

/** Handles process-level `SubagentScheduler` RPC methods for the agent sidecar. */
export async function handleSubagentSchedulerRpc<T extends ScheduledDelegation>(
  method: string,
  params: Record<string, unknown>,
  scheduler: SubagentScheduler<T>,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (method) {
    case "agent.stopSubagents": {
      const sessionId = String(params.sessionId ?? "");
      const ids = params.delegationIds;
      if (
        ids !== undefined &&
        (!Array.isArray(ids) ||
          ids.length === 0 ||
          ids.length > 100 ||
          ids.some((id) => typeof id !== "string" || !id.trim()))
      ) {
        throw new Error("Invalid delegation IDs");
      }
      const result = await scheduler.stop(sessionId, ids as string[] | undefined, {
        suppressDelivery: params.suppressDelivery === true,
      });
      return { handled: true, result: { pending: result.stopPending.map((record) => record.delegationId) } };
    }
    case "agent.listSubagents": {
      const sessionId = String(params.sessionId ?? "");
      const sources = new Set<string>();
      const received = Array.isArray(params.acceptedDeliveryIds)
        ? new Set(params.acceptedDeliveryIds.filter((id): id is string => typeof id === "string")) : undefined;
      return {
        handled: true,
        result: {
          subagents: scheduler.listSummaries(sessionId),
          pendingDeliveryCount: scheduler.outstandingDeliveryCount(sessionId),
          hasActiveOrPending: scheduler.hasActiveOrPending(sessionId, received, sources),
          pendingTurnIds: [...sources],
        },
      };
    }
    case "agent.listPendingSubagentDeliveries": {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
      return { handled: true, result: { sessions: scheduler.listPendingDeliveries(sessionId) } };
    }
    case "agent.claimSubagentDeliveries": {
      const sessionId = String(params.sessionId ?? "");
      const ids = Array.isArray(params.ids)
        ? params.ids.filter((id: unknown): id is string => typeof id === "string")
        : undefined;
      return { handled: true, result: { deliveries: scheduler.claimDeliveries(sessionId, ids) } };
    }
    case "agent.requeueSubagentDeliveries": {
      const sessionId = String(params.sessionId ?? "");
      const items = Array.isArray(params.deliveries)
        ? params.deliveries.filter(isSubagentDeliveryItem)
        : [];
      scheduler.requeueDeliveries(sessionId, items);
      return { handled: true, result: { ok: true } };
    }
    case "agent.ackSubagentDeliveries": {
      const sessionId = String(params.sessionId ?? "");
      const rawIds = params.ids;
      if (
        rawIds !== undefined &&
        (!Array.isArray(rawIds) ||
          rawIds.length === 0 ||
          rawIds.length > 100 ||
          rawIds.some((id: unknown) => typeof id !== "string" || !id.trim()))
      ) {
        throw new Error("Invalid delegation IDs");
      }
      return {
        handled: true,
        result: {
          ok: true,
          acknowledged: scheduler.ackDeliveries(sessionId, rawIds as string[] | undefined),
        },
      };
    }
    case "agent.suppressSubagentDeliveries": {
      const sessionId = String(params.sessionId ?? "");
      scheduler.suppressPendingDeliveries(sessionId);
      return { handled: true, result: { ok: true } };
    }
    default:
      return { handled: false };
  }
}
