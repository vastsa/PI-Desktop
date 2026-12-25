import { createHash } from "node:crypto";
import type {
  AgentEventEnvelope,
  SubagentDeliveryItem,
  UiMessage,
} from "@pi-desktop/shared";
import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
import {
  AUTOMATIC_BACKGROUND_COMPLETION_ID_PREFIX,
  AUTOMATIC_BACKGROUND_COMPLETION_TOOL_NAME,
  AUTOMATIC_SUBAGENT_COMPLETION_ID_PREFIX,
  AUTOMATIC_SUBAGENT_COMPLETION_TOOL_NAME,
  automaticCompletionHeader,
} from "@pi-desktop/shared";

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

function errorCode(error: unknown): unknown {
  const value = error as { errorCode?: unknown; code?: unknown; data?: { errorCode?: unknown } } | null;
  return value?.errorCode ?? value?.code ?? value?.data?.errorCode;
}

async function acknowledge(host: Host, sessionId: string, id: string): Promise<void> {
  try {
    await host.call("backgroundContinuations.consume", { sessionId, id });
  } catch (error) {
    // Neither a pruned job nor an older Host without this control plane can
    // later deliver this intent.
    const code = errorCode(error);
    if (code !== "NOT_FOUND" && code !== "METHOD_NOT_FOUND" && code !== -32601) throw error;
  }
}

const origins = new WeakMap<object, TrustedBackgroundContinuation>();
export function backgroundContinuationRequest<T extends object>(
  request: T,
  origin: TrustedBackgroundContinuation,
): T {
  origins.set(request, origin);
  return request;
}
export function backgroundContinuationOrigin(request: object) {
  return origins.get(request);
}

export const MAX_CONSECUTIVE_IDENTICAL_FAILURES = 3;

export type ContinuationCircuitBreaker = {
  canContinue(sessionId: string): boolean;
  recordContinuation(sessionId: string, failureSignature?: string): boolean;
  recordUserPrompt(sessionId: string): void;
  reset(sessionId: string): void;
};

/** Only background Bash has a receive-side repeated-error guard. */
export function createContinuationCircuitBreaker(): ContinuationCircuitBreaker {
  const failures = new Map<string, { signature: string; count: number }>();
  const reset = (sessionId: string) => { failures.delete(sessionId); };
  const canContinue = (sessionId: string) =>
    (failures.get(sessionId)?.count ?? 0) < MAX_CONSECUTIVE_IDENTICAL_FAILURES;
  return {
    canContinue,
    recordContinuation(sessionId, signature) {
      if (!canContinue(sessionId)) return false;
      const previous = failures.get(sessionId);
      if (!signature) reset(sessionId);
      else failures.set(sessionId, { signature, count: previous?.signature === signature ? previous.count + 1 : 1 });
      return canContinue(sessionId);
    },
    recordUserPrompt: reset,
    reset,
  };
}

/** Bounded original output is delivered as a tool result, never a user instruction. */
export function backgroundCompletionMessage(
  id: string,
  turnId: string,
  snapshot: unknown,
): UiMessage {
  return backgroundBatchCompletionMessage([id], turnId, [snapshot]);
}

/** Delivers one or more settled background Bash jobs in a single continuation turn. */
export function backgroundBatchCompletionMessage(
  ids: readonly string[],
  turnId: string,
  snapshots: readonly unknown[],
  sourceTurnId?: string,
  requestId?: string,
): UiMessage {
  const primaryId = ids[0] ?? "batch";
  const toolCallId = `${AUTOMATIC_BACKGROUND_COMPLETION_ID_PREFIX}${primaryId}`;
  const isSingle = snapshots.length === 1;
  const payload = isSingle ? snapshots[0] : { jobs: snapshots };
  const header = automaticCompletionHeader("background", snapshots.length);
  return {
    id: toolCallId,
    turnId,
    role: "tool",
    content: "",
    toolName: AUTOMATIC_BACKGROUND_COMPLETION_TOOL_NAME,
    toolCallId,
    toolArgs: isSingle ? { id: primaryId } : { ids: [...ids] },
    toolStatus: "success",
    status: "complete",
    createdAt: new Date().toISOString(),
    toolResult: {
      content: [{ type: "text", text: `${header}\n${JSON.stringify(payload)}` }],
      details: {
        automaticBackgroundCompletion: true,
        ...(sourceTurnId ? { sourceTurnId } : {}),
        ...(requestId ? { requestId } : {}),
        ...(isSingle ? { job: snapshots[0] } : { jobs: snapshots }),
      },
    },
  };
}

/** Delivers one or more settled subagent reports in a single continuation turn. */
export function subagentBatchCompletionMessage(
  turnId: string,
  deliveries: readonly SubagentDeliveryItem[],
  requestId?: string,
): UiMessage {
  const ids = deliveries.map(({ delegationId }) => delegationId);
  const primaryId = deliveries[0]?.delegationId ?? "subagents";
  const toolCallId = `${AUTOMATIC_SUBAGENT_COMPLETION_ID_PREFIX}${ids.length > 1 ? subagentBatchKey("", ids) : primaryId}`;
  const header = automaticCompletionHeader("subagent", deliveries.length);
  const structured = deliveries.map((item) => ({
    delegationId: item.delegationId,
    agent: item.agentName,
    status: item.status,
    turns: item.turns,
    toolCalls: item.toolCalls,
    durationMs: item.durationMs,
    ...(item.modelId ? { modelId: item.modelId } : {}),
    reportKind: item.reportKind ?? (item.status === "completed" ? "final" : undefined),
    ...(item.error ? { error: item.error } : {}),
    report: item.report,
  }));
  const payload = deliveries.length === 1 ? structured[0] : { reports: structured };

  return {
    id: toolCallId,
    turnId,
    role: "tool",
    content: "",
    toolName: AUTOMATIC_SUBAGENT_COMPLETION_TOOL_NAME,
    toolCallId,
    toolArgs: { delegationIds: deliveries.map((d) => d.delegationId) },
    toolStatus: "success",
    status: "complete",
    createdAt: new Date().toISOString(),
    toolResult: {
      content: [{ type: "text", text: `${header}\n${JSON.stringify(payload)}` }],
      details: {
        automaticSubagentCompletion: true,
        ...(requestId ? { requestId } : {}),
        delegations: deliveries,
      },
    },
  };
}

/**
 * Main schedules, Host owns intent/claim. Busy sessions are retried without
 * entering the user queue; concurrent completions for the same session are
 * merged into one continuation turn.
 */
export function createBackgroundContinuationCoordinator(deps: {
  getHost: () => Host | null;
  start: (sessionId: string, origin: TrustedBackgroundContinuation) => Promise<unknown>;
  isQuitting: () => boolean;
  log: (message: string, error: unknown) => void;
  circuitBreaker?: ContinuationCircuitBreaker;
  onSettledNotify?: (sessionId: string, count: number) => void;
  onCircuitBreakerTripped?: (sessionId: string) => void;
  onSessionSettledWithoutStart?: (sessionId: string) => void;
  debounceMs?: number;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let readFailures = 0;
  let disposed = false;
  const received = new WeakMap<object, Map<string, string>>();
  const rejected = new WeakMap<Host, Map<string, string>>();
  const notifiedIds = new Set<string>();
  let again = false;
  const observations = new Set<Promise<unknown>>();
  const waitingTools = new Set<string>();
  const key = (session: string, call: string) => `${session}:${call}`;
  const debounceMs = deps.debounceMs ?? 250;

  async function rejectBatch(host: Host, sessionId: string, ids: string[]) {
    const pending = rejected.get(host) ?? new Map<string, string>();
    rejected.set(host, pending);
    for (const id of ids) {
      notifiedIds.delete(id);
      pending.set(id, sessionId);
      try {
        await host.call("backgroundContinuations.fail", { sessionId, id });
      } catch (error) {
        if (errorCode(error) !== "NOT_FOUND") {
          deps.log("Background continuation rejection failed", error);
          continue;
        }
      }
      pending.delete(id);
    }
    if (![...pending.values()].includes(sessionId)) deps.onSessionSettledWithoutStart?.(sessionId);
    return pending.size > 0;
  }

  function wake() {
    if (disposed || deps.isQuitting()) return;
    if (running) {
      again = true;
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void drain();
    }, debounceMs);
  }

  async function drain() {
    if (running || disposed || deps.isQuitting()) return;
    running = true;
    let retry = false;
    let reading = true;
    let retryDelay = 1000;
    const host = deps.getHost();
    try {
      await Promise.allSettled(observations);
      if (!host || deps.getHost() !== host) return;
      const outstanding = rejected.get(host);
      if (outstanding?.size) {
        for (const sessionId of new Set(outstanding.values())) {
          await rejectBatch(host, sessionId, [...outstanding].filter(([, owner]) => owner === sessionId).map(([id]) => id));
        }
        retry = outstanding.size > 0;
      }
      for (const [id, sessionId] of received.get(host) ?? []) {
        await acknowledge(host, sessionId, id);
        received.get(host)?.delete(id);
      }
      const { tasks } = await host.call<{
        tasks: Array<{ id: string; sessionId: string; sourceTurnId?: string; requestId?: string; state?: string; exitCode?: number | null }>;
      }>("backgroundContinuations.list", {});
      reading = false;
      readFailures = 0;

      // Prune notified IDs that are no longer pending on host.
      const liveIds = new Set(tasks.map((t) => t.id));
      for (const id of notifiedIds) {
        if (!liveIds.has(id)) notifiedIds.delete(id);
      }

      const bySource = new Map<string, typeof tasks>();
      for (const task of tasks) {
        if (received.get(host)?.has(task.id) || rejected.get(host)?.has(task.id)) {
          retry = true;
          continue;
        }
        const key = JSON.stringify([task.sessionId, task.sourceTurnId, task.requestId]);
        const list = bySource.get(key) ?? [];
        list.push(task);
        bySource.set(key, list);
      }

      for (const sessionTasks of bySource.values()) {
        const { sessionId, sourceTurnId, requestId } = sessionTasks[0];
        if (disposed || deps.isQuitting() || deps.getHost() !== host) break;
        const ids = sessionTasks.map((t) => t.id);
        const freshCount = ids.filter((id) => !notifiedIds.has(id)).length;
        if (freshCount > 0) {
          for (const id of ids) notifiedIds.add(id);
          deps.onSettledNotify?.(sessionId, freshCount);
        }
        if (deps.circuitBreaker && !deps.circuitBreaker.canContinue(sessionId)) {
          deps.onCircuitBreakerTripped?.(sessionId);
          if (await rejectBatch(host, sessionId, ids)) retry = true;
          continue;
        }
        const allFailed =
          sessionTasks.length > 0 && sessionTasks.every((t) => t.state === "failed");
        const failureSignature = allFailed
          ? `bash:failed:${sessionTasks.map((t) => String(t.exitCode ?? "unknown")).join(",")}`
          : undefined;
        try {
          await deps.start(sessionId, { kind: "bash", id: ids[0], ids, host,
            ...(sourceTurnId ? { sourceTurnId } : {}), ...(requestId ? { requestId } : {}) });
          for (const id of ids) notifiedIds.delete(id);
          deps.circuitBreaker?.recordContinuation(sessionId, failureSignature);
        } catch (error) {
          const code = errorCode(error);
          if (code === "AGENT_BUSY") {
            retry = true;
          } else {
            deps.log("Background continuation was not started", error);
            deps.circuitBreaker?.recordContinuation(
              sessionId,
              String(code ?? failureSignature ?? "ERROR"),
            );
            // One failed attempt is visible and cannot spend tokens in a retry loop.
            if (await rejectBatch(host, sessionId, ids)) retry = true;
          }
        }
      }
    } catch (error) {
      deps.log("Background continuation check failed", error);
      const code = errorCode(error);
      const retryRead =
        reading &&
        host !== null &&
        deps.getHost() === host &&
        code !== "METHOD_NOT_FOUND" &&
        code !== -32601;
      retry = retry || Boolean(host && received.get(host)?.size) || retryRead;
      if (retryRead) retryDelay = Math.min(30_000, 1000 * 2 ** Math.min(readFailures++, 5));
    } finally {
      running = false;
      if (again || retry) {
        again = false;
        if (!disposed && !deps.isQuitting()) {
          timer = setTimeout(() => {
            timer = undefined;
            void drain();
          }, retryDelay);
        }
      }
    }
  }

  return {
    wake,
    observe(envelope: AgentEventEnvelope) {
      if (envelope.parentToolCallId) return;
      const event = envelope.event;
      if (event.type === "agent_end") {
        for (const id of waitingTools) {
          if (id.startsWith(`${envelope.sessionId}:`)) waitingTools.delete(id);
        }
      } else if (event.type === "tool_start") {
        const id = key(envelope.sessionId, event.toolCallId);
        if (
          event.toolName === "BashOutput" ||
          event.toolName === "BashStop" ||
          event.toolName === "TaskWait" ||
          event.toolName === "TaskStop"
        ) {
          waitingTools.add(id);
        } else {
          waitingTools.delete(id);
        }
      } else if (
        event.type === "tool_end" &&
        waitingTools.delete(key(envelope.sessionId, event.toolCallId)) &&
        !event.isError
      ) {
        const details = (event.result as { details?: { status?: unknown; job?: { job?: { kind?: unknown; id?: unknown }; state?: unknown } } } | undefined)?.details;
        const snapshot = details?.job;
        if (
          details?.status !== "completed" ||
          snapshot?.job?.kind !== "bash" ||
          typeof snapshot.job.id !== "string" ||
          snapshot.state === "running"
        ) {
          return;
        }
        const host = deps.getHost();
        if (!host) return;
        const jobId = snapshot.job.id;
        const pending = received.get(host) ?? new Map<string, string>();
        received.set(host, pending);
        pending.set(jobId, envelope.sessionId);
        const operation = acknowledge(host, envelope.sessionId, jobId);
        observations.add(operation);
        void operation
          .then(
            () => pending.delete(jobId),
            (error) => deps.log("Background result acknowledgement failed", error),
          )
          .finally(() => {
            observations.delete(operation);
            if (pending.size) wake();
          });
      }
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
      waitingTools.clear();
    },
  };
}

export function subagentBatchKey(sessionId: string, ids: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([sessionId, ...ids])).digest("hex");
}
