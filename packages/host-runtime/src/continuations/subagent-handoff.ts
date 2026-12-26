import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
import type { AgentEventEnvelope, SubagentDeliveryItem, UiMessage } from "@pi-desktop/shared";
import { subagentBatchCompletionMessage, subagentBatchKey } from "./background-continuations.js";

export type SubagentOrigin = Extract<TrustedBackgroundContinuation, { kind: "subagent" }>;
export type DeliveryClient = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

/** One immutable set of reports, but potentially several *admission* attempts. */
export type ReportBatch = {
  key: string;
  sessionId: string;
  ids: string[];
  deliveries: SubagentDeliveryItem[];
  source: DeliveryClient;
  written?: UiMessage;
  attempted?: UiMessage;
  attemptedTurnIds?: string[];
  dispatch?: { sidecar: object; turnId: string };
  acceptedTurnId?: string;
  rejected?: string;
  cancelled?: boolean;
  recovered?: boolean;
  deliveryRetries: number;
  receiptRetries: number;
  retryAt: number;
};

// The object passed through Agent Host is the capability. A cloned request,
// transcript message or a renderer-supplied ID cannot bind a receipt to a turn.
const attempts = new WeakMap<SubagentOrigin, { batch: ReportBatch; sidecar: object }>();

export function bindReportBatch(batch: ReportBatch, host: object, sidecar: object): SubagentOrigin {
  const origin: SubagentOrigin = {
    kind: "subagent", id: batch.ids[0], ids: batch.ids, deliveries: batch.deliveries, host,
  };
  attempts.set(origin, { batch, sidecar });
  return origin;
}

export function newBatch(sessionId: string, source: DeliveryClient, deliveries: SubagentDeliveryItem[]): ReportBatch {
  const ids = deliveries.map(item => item.delegationId);
  return {
    key: subagentBatchKey(sessionId, ids), sessionId, source, deliveries, ids,
    retryAt: 0, deliveryRetries: 0, receiptRetries: 0,
  };
}

export function assertReportCurrent(origin: SubagentOrigin, sidecar: object, sessionId: string) {
  const attempt = attempts.get(origin);
  if (attempt && (attempt.sidecar !== sidecar || attempt.batch.cancelled || attempt.batch.sessionId !== sessionId)) {
    throw Object.assign(new Error("Subagent delivery revoked"), { errorCode: "SUBAGENT_DELIVERY_REVOKED" });
  }
}

export async function persistTaskReport(
  origin: SubagentOrigin, sessionId: string, turnId: string, host: DeliveryClient,
  sidecar: object, isCurrent: () => boolean, emit: (event: AgentEventEnvelope) => void,
  requestId?: string,
): Promise<UiMessage> {
  const check = () => {
    assertReportCurrent(origin, sidecar, sessionId);
    if (!isCurrent()) throw new Error("Subagent continuation admission expired");
  };
  check();
  const batch = attempts.get(origin)?.batch;
  const prior = batch?.written ?? batch?.attempted;
  const priorTurnIds = batch?.written?.turnId
    ? [batch.written.turnId]
    : [...new Set([...(batch?.attemptedTurnIds ?? []), ...(prior?.turnId ? [prior.turnId] : [])])];
  const message = prior ? { ...prior, turnId } : subagentBatchCompletionMessage(turnId, origin.deliveries, requestId);
  if (prior?.turnId !== turnId) {
    if (batch) {
      batch.attempted = message;
      batch.attemptedTurnIds = [...new Set([...priorTurnIds, turnId])];
    }
    const result = await host.call<{ rebound?: boolean }>("session.appendMessage", {
      sessionId, message, turnId,
      ...(prior ? { retryFromTurnId: prior.turnId } : {}),
      ...(priorTurnIds.length > 1 ? { retryFromTurnIds: priorTurnIds } : {}),
    });
    if (prior && !result?.rebound) throw new Error("TaskReport retry binding not confirmed");
    if (batch) {
      batch.written = message;
      batch.attemptedTurnIds = [turnId];
    }
    check();
    emit({ sessionId, turnId, ts: Date.now(), event: { type: "message_end", message } });
  }
  check();
  // A transport error after this point is ambiguous. Only a matching runtime
  // event or an explicit prompt receipt proves admission. Never infer it from
  // the transcript row we just wrote ourselves.
  if (batch) batch.dispatch = { sidecar, turnId };
  return { ...message, turnId };
}

export function recordPromptReceipt(origin: SubagentOrigin, turnId: string, result: { accepted: boolean; turnId: string }) {
  const batch = attempts.get(origin)?.batch;
  if (result.accepted !== true || result.turnId !== turnId) {
    if (batch && result.accepted === false) batch.dispatch = undefined;
    throw new Error("No matching subagent continuation receipt");
  }
  if (batch && !batch.cancelled) batch.acceptedTurnId = turnId;
}

export function observePromptReceipt(batch: ReportBatch, sidecar: object, envelope: AgentEventEnvelope): boolean {
  if (batch.cancelled || batch.acceptedTurnId || batch.sessionId !== envelope.sessionId ||
      envelope.parentToolCallId || !batch.dispatch || batch.dispatch.sidecar !== sidecar ||
      batch.dispatch.turnId !== envelope.turnId) return false;
  switch (envelope.event.type) {
    case "agent_start": case "turn_start": case "turn_end": case "error":
      batch.acceptedTurnId = envelope.turnId;
      return true;
    default: return false;
  }
}

export type LiveList = { subagents: import("@pi-desktop/shared").SubagentLiveSummary[]; pendingDeliveryCount: number; hasActiveOrPending?: boolean };
export interface DeliveryView {
  cancel(sessionId: string, ids?: string[]): void;
  list(sessionId: string, sidecar: DeliveryClient | null): Promise<LiveList>;
}
