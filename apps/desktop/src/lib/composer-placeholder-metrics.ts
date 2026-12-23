import type { UiMessage } from "@pi-desktop/shared";

export const COMPOSER_TPS_REFRESH_MS = 1_000;
export const CODE_POINTS_PER_ESTIMATED_TOKEN = 4;

export type ComposerRuntimeMetrics = {
  ttftMs?: number;
  tps?: number;
  estimated: boolean;
};

export function estimateOutputTokens(message: UiMessage): number {
  const visible = `${message.thinking ?? ""}${message.content ?? ""}`.trim();
  return visible
    ? Math.max(1, Math.ceil(Array.from(visible).length / CODE_POINTS_PER_ESTIMATED_TOKEN))
    : 0;
}

export function nextComposerTpsRefresh(
  now: number,
  lastRefreshAt: number | undefined,
): number | undefined {
  if (lastRefreshAt === undefined) return now;
  if (now - lastRefreshAt < COMPOSER_TPS_REFRESH_MS) return undefined;
  return now;
}

export function composerRuntimeMetrics(
  messages: readonly UiMessage[],
  now = Date.now(),
): ComposerRuntimeMetrics | undefined {
  let latestAssistant: UiMessage | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "assistant" && !message.error) {
      latestAssistant = message;
      break;
    }
  }
  if (!latestAssistant || latestAssistant.status !== "streaming") return undefined;

  const providerWaitMs = latestAssistant.providerWaitMs;
  const ttftMs =
    Number.isFinite(providerWaitMs) && providerWaitMs !== undefined
      ? providerWaitMs
      : undefined;
  const reported = latestAssistant.usage?.outputTokens;
  const estimated = estimateOutputTokens(latestAssistant);
  const outputTokens = reported !== undefined && reported > 0 ? reported : estimated;

  const liveMs = now - Date.parse(latestAssistant.createdAt);
  const streamMs =
    Number.isFinite(latestAssistant.modelStreamDurationMs) &&
    latestAssistant.modelStreamDurationMs !== undefined &&
    latestAssistant.modelStreamDurationMs > 0
      ? latestAssistant.modelStreamDurationMs
      : Number.isFinite(liveMs) && liveMs > 0
        ? liveMs
        : undefined;
  const tps =
    streamMs !== undefined && outputTokens > 0
      ? Math.round(outputTokens / (streamMs / 1000))
      : undefined;

  return {
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(tps !== undefined ? { tps } : {}),
    estimated: reported === undefined || reported <= 0,
  };
}
