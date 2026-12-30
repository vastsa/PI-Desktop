import {
  canonicalEndpointUrl,
  modelWireIdsEqual,
  type LiveContextWindowEntry,
  type ModelInfo,
  type ProviderPublic,
} from "@pi-desktop/shared";

export function liveContextKey(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`;
}

export function liveContextWindowValue(
  entry: LiveContextWindowEntry | undefined,
): number | undefined {
  const value = typeof entry === "number" ? entry : entry?.contextWindow;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

/** The newest direct-probe or discovery-refresh start attached to an entry. */
export function liveContextEvidenceStartedAt(
  entry: LiveContextWindowEntry | undefined,
): number | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const timestamps = [entry.probeStartedAt, entry.refreshStartedAt].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
  return timestamps.length > 0 ? Math.max(...timestamps) : undefined;
}

/**
 * Numeric entries predate endpoint metadata. They remain usable only when the
 * current provider has no endpoint to contradict them. Object entries must
 * name the same canonical provider endpoint as the current provider.
 *
 * `providerBaseUrl` retains the saved owner when discovery resolved a different
 * candidate base URL. The probed `baseUrl` remains the actual evidence URL.
 */
export function liveContextEndpointMatches(
  entry: LiveContextWindowEntry | undefined,
  provider: Pick<ProviderPublic, "baseUrl"> | undefined,
): boolean {
  if (!entry) return false;
  const providerBaseUrl = provider?.baseUrl?.trim() ?? "";
  if (typeof entry === "number") return !providerBaseUrl;
  const entryBaseUrl = entry.baseUrl?.trim() ?? "";
  const ownerBaseUrl = entry.providerBaseUrl?.trim() || entryBaseUrl;
  if (!ownerBaseUrl || !providerBaseUrl) {
    return !ownerBaseUrl && !providerBaseUrl;
  }
  return canonicalEndpointUrl(ownerBaseUrl) === canonicalEndpointUrl(providerBaseUrl);
}

export function liveContextWindowForProvider(
  liveContextWindows: Record<string, LiveContextWindowEntry> | undefined,
  providerId: string,
  modelId: string,
  provider: Pick<ProviderPublic, "baseUrl"> | undefined,
): number | undefined {
  const entry = liveContextWindows?.[liveContextKey(providerId, modelId)];
  return liveContextEndpointMatches(entry, provider)
    ? liveContextWindowValue(entry)
    : undefined;
}

/**
 * Reconcile existing live values with one successful endpoint discovery.
 * A probe started during that discovery is newer evidence and is retained.
 * Other entries are replaced by the discovery's value, or removed when the
 * discovery no longer reports a usable capacity for that model.
 */
export function reconcileLiveContextWindows(
  liveContextWindows: Record<string, LiveContextWindowEntry>,
  providerId: string,
  provider: ProviderPublic | undefined,
  models: readonly ModelInfo[],
  refreshStartedAt: number,
  discoveryBaseUrl?: string,
): Record<string, LiveContextWindowEntry> {
  const next = { ...liveContextWindows };
  const prefix = `${providerId}:`;
  const ownerEndpoint = provider?.baseUrl?.trim() ?? "";
  const discoveryEndpoint = ownerEndpoint
    ? discoveryBaseUrl?.trim() || ownerEndpoint
    : "";
  for (const key of Object.keys(next)) {
    if (!key.startsWith(prefix)) continue;
    const modelId = key.slice(prefix.length);
    const binding = provider?.models?.find((candidate) =>
      modelWireIdsEqual(candidate.id, modelId));
    if (binding?.contextWindowSource === "user") {
      delete next[key];
      continue;
    }

    const current = next[key];
    const currentObject = typeof current === "object" && current !== null
      ? current
      : undefined;
    const owned = liveContextEndpointMatches(current, provider);
    const probeStartedAt = currentObject?.probeStartedAt;
    const previousRefreshStartedAt = currentObject?.refreshStartedAt;
    const newerProbe = owned &&
      typeof probeStartedAt === "number" && Number.isFinite(probeStartedAt) &&
      probeStartedAt > refreshStartedAt;
    const newerRefresh = owned &&
      typeof previousRefreshStartedAt === "number" &&
      Number.isFinite(previousRefreshStartedAt) &&
      previousRefreshStartedAt > refreshStartedAt;
    if (newerProbe || newerRefresh) continue;

    const model = models.find((candidate) =>
      modelWireIdsEqual(candidate.modelId, modelId));
    const contextWindow = model?.contextWindow;
    if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
      const rounded = Math.round(contextWindow);
      if (Number.isSafeInteger(rounded) && rounded > 0) {
        next[key] = {
          contextWindow: rounded,
          ...(discoveryEndpoint ? { baseUrl: discoveryEndpoint } : {}),
          ...(ownerEndpoint && discoveryEndpoint &&
            canonicalEndpointUrl(ownerEndpoint) !== canonicalEndpointUrl(discoveryEndpoint)
            ? { providerBaseUrl: ownerEndpoint }
            : {}),
          refreshStartedAt,
        };
        continue;
      }
    }
    delete next[key];
  }
  return next;
}
