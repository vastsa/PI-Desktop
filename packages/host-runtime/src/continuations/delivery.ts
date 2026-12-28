import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
import type { AgentEventEnvelope, UiMessage } from "@pi-desktop/shared";
import { backgroundBatchCompletionMessage } from "./background-continuations.js";
import { persistTaskReport, type DeliveryClient } from "./subagent-handoff.js";

/** Only call after admission and durable turn creation. */
export async function deliverContinuation(
  background: TrustedBackgroundContinuation, sessionId: string, turnId: string,
  host: DeliveryClient, sidecar: object, isCurrent: () => boolean,
  emit: (event: AgentEventEnvelope) => void, requestId?: string,
): Promise<UiMessage> {
  if (background.host !== host || !isCurrent()) throw new Error("Background continuation admission expired");
  if (background.kind === "subagent") {
    return persistTaskReport(background, sessionId, turnId, host, sidecar, isCurrent, emit, requestId);
  }
  const batchIds = background.ids && background.ids.length > 0 ? background.ids : [background.id];
  let snapshots: unknown[];
  if (batchIds.length > 1) {
    const batch = await host.call<{ jobs: unknown[] }>("backgroundContinuations.claimBatch", {
      sessionId,
      ids: batchIds,
      turnId,
    });
    snapshots = batch.jobs;
  } else {
    const snapshot = await host.call("backgroundContinuations.claim", {
      sessionId,
      id: batchIds[0],
      turnId,
    });
    snapshots = [snapshot];
  }
  const claimedIds = snapshots
    .map((entry) => (entry as { job?: { id?: unknown } } | null)?.job?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const completion = backgroundBatchCompletionMessage(
    claimedIds.length > 0 ? claimedIds : batchIds,
    turnId,
    snapshots,
    background.sourceTurnId,
    requestId,
  );
  await host.call("session.appendMessage", { sessionId, message: completion, turnId });
  emit({ sessionId, turnId, ts: Date.now(), event: { type: "message_end", message: completion } });
  if (!isCurrent()) throw new Error("Background continuation dispatch expired");
  return completion;
}
