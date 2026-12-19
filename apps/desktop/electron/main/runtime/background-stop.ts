import { ErrorCodes } from "@pi-desktop/shared";

/**
 * Fail-closed background stop for transcript rewrites (regenerate, edit, truncate).
 * Retries transient RPC failures once and reports failure instead of allowing a
 * rewrite while a subagent or pending Bash continuation can still append.
 */
type RpcClient = {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
};

type StopResponse = {
  ok?: boolean;
  pending?: unknown;
};

async function stopWithRetry(
  client: RpcClient,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await client.call<StopResponse>(method, params);
      if (result?.ok === false) throw new Error(`${method} rejected the stop request`);
      if (method === "agent.stopSubagents") {
        if (!Array.isArray(result?.pending)) {
          throw Object.assign(new Error("Subagents returned no pending stop list"), {
            stopIncomplete: true,
          });
        }
        if (result.pending.length > 0) {
          throw Object.assign(
            new Error(`Subagents are still stopping: ${result.pending.join(", ")}`),
            { stopIncomplete: true },
          );
        }
      }
      return;
    } catch (error) {
      lastError = error;
      if ((error as { stopIncomplete?: boolean } | null)?.stopIncomplete) break;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw lastError;
}

export async function stopBackgroundWorkForTranscriptRewrite(deps: {
  sidecar: RpcClient | null | undefined;
  host: RpcClient | null | undefined;
  sessionId: string;
}): Promise<{ ok: true } | { ok: false; reason: unknown }> {
  const calls: Array<{ client: RpcClient | null | undefined; method: string; params: Record<string, unknown> }> = [
    {
      client: deps.sidecar,
      method: "agent.stopSubagents",
      params: { sessionId: deps.sessionId, suppressDelivery: true },
    },
    {
      client: deps.host,
      method: "backgroundContinuations.cancel",
      params: { sessionId: deps.sessionId },
    },
  ];
  const results = await Promise.allSettled(
    calls.map(({ client, method, params }) =>
      client ? stopWithRetry(client, method, params) : Promise.reject(new Error(`${method}: client unavailable`)),
    ),
  );
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  return failure ? { ok: false, reason: failure.reason } : { ok: true };
}

/** Fail closed with the shared error code when transcript-rewrite stop cannot be confirmed. */
export async function stopBackgroundWorkOrThrow(deps: {
  sidecar: RpcClient | null | undefined;
  host: RpcClient | null | undefined;
  sessionId: string;
  onFailure?: (reason: unknown) => void;
}): Promise<void> {
  const result = await stopBackgroundWorkForTranscriptRewrite(deps);
  if (result.ok) return;
  deps.onFailure?.(result.reason);
  throw Object.assign(
    new Error("Could not stop background work before rewriting the transcript"),
    { errorCode: ErrorCodes.BACKGROUND_STOP_FAILED },
  );
}
