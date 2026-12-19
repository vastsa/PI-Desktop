/**
 * Fail-closed background stop for transcript rewrites (regenerate, edit, truncate).
 * Retries transient RPC failures once and reports failure instead of allowing a
 * rewrite while a subagent or pending Bash continuation can still append.
 */
type RpcClient = {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
};

async function stopWithRetry(
  client: RpcClient,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await client.call(method, params);
      return;
    } catch (error) {
      lastError = error;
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
