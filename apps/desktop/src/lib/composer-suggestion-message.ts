import type { ComposerSuggestionMessage } from "@pi-desktop/shared";

export function parseSuggestionMessage(payload: unknown): ComposerSuggestionMessage | undefined {
  if (!payload || typeof payload !== "object") return;
  const { kind, sessionId, requestId, pluginId, turnId, text, candidates, revision, validUntil,
    expiresAt, retainForSession, replaceRequestId, controls, preserveRetained } = payload as Record<string, unknown>;
  if (kind === "clear") {
    return {
      kind,
      ...(typeof pluginId === "string" && pluginId ? { pluginId } : {}),
      ...(typeof sessionId === "string" && sessionId ? { sessionId } : {}),
      ...(preserveRetained === true ? { preserveRetained } : {}),
    };
  }
  if (typeof requestId !== "string" || typeof sessionId !== "string") return;
  if (kind === "target") {
    if (retainForSession === true && typeof pluginId === "string" && pluginId) {
      return { kind, requestId, sessionId, pluginId, retainForSession,
        ...(typeof replaceRequestId === "string" ? { replaceRequestId } : {}) };
    }
    return { kind, requestId, sessionId };
  }
  if (kind !== "offer" || typeof pluginId !== "string" || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return;
  const offer = {
    kind: "offer" as const, requestId, pluginId, sessionId, expiresAt,
    ...(typeof turnId === "string" && turnId ? { turnId } : {}),
  };
  if (candidates === undefined) return typeof text === "string" ? { ...offer, text } : undefined;
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 3 ||
      !candidates.every((line) => typeof line === "string" && line) || typeof revision !== "string" || !revision ||
      typeof validUntil !== "number" || !Number.isFinite(validUntil)) return;
  const flags = controls && typeof controls === "object" ? controls as Record<string, unknown> : {};
  return {
    ...offer, candidates, revision, validUntil,
    ...(retainForSession === true ? { retainForSession, controls: {
      navigate: flags.navigate === true, regenerate: flags.regenerate === true,
    } } : {}),
  };
}
