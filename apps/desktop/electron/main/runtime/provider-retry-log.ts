import type { Logger } from "../logger";

const events = new Set(["started", "attempt", "recovery", "succeeded", "stopped"]);
const choices = {
  kind: ["session", "delegate", "summary"], phase: ["request", "stream"],
  reason: ["cancelled", "terminal", "disposed"], action: ["rebuilt", "throttled", "online", "resume"],
  networkRoute: ["direct", "system-proxy", "environment-proxy", "http-proxy", "socks5-proxy"],
};

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w.:@+/-]{1,256}$/.test(value) && !value.includes("://")
    ? value : undefined;
}

/** Treat sidecar data as untrusted. In particular never forward free-form error details. */
export function logProviderRetry(logger: Pick<Logger, "app">, value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  const sessionId = identifier(row.sessionId);
  const requestId = identifier(row.requestId);
  if (!sessionId || !requestId || typeof row.event !== "string" || !events.has(row.event)) return;
  const data: Record<string, string | number | boolean | undefined> = {
    providerId: identifier(row.providerId), modelId: identifier(row.modelId),
  };
  for (const [key, allowed] of Object.entries(choices)) {
    const field = row[key];
    if (typeof field === "string" && allowed.includes(field)) data[key] = field;
  }
  for (const key of ["attempt", "elapsedMs", "providerStatus", "requestBytes", "requestMessages",
    "lastAttemptMs", "localMs", "serverMs", "delayMs"]) {
    const n = row[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) data[key] = n;
  }
  for (const key of ["receivedHeaders", "receivedOutput", "infinite"]) {
    if (typeof row[key] === "boolean") data[key] = row[key];
  }
  if (typeof row.networkCode === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(row.networkCode)) {
    data.networkCode = row.networkCode;
  }
  logger.app("provider", "info", `provider retry ${row.event}`, {
    event: `provider.retry.${row.event}`, requestId, sessionId, turnId: identifier(row.turnId),
    parentToolCallId: identifier(row.parentToolCallId), data,
    code: typeof row.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(row.code) ? row.code : undefined,
  });
}
