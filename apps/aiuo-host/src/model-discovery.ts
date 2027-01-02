import {
  discoveryProbeUrl,
  discoveryStyleForApiStyle,
  type CatalogApiStyle,
  type DiscoveryStyle,
  type EndpointCandidate,
} from "@pi-desktop/shared";

const DISCOVERY_TIMEOUT_MS = 10_000;
const DISCOVERY_SWEEP_BUDGET_MS = 12_000;
const MAX_MODELS = 500;
const MAX_REDIRECTS = 3;
const RESERVED_DISCOVERY_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "host",
  "content-type",
  "content-length",
  "cookie",
  "set-cookie",
  "connection",
  "x-api-key",
  "api-key",
  "chatgpt-account-id",
]);

export type DiscoveredModel = {
  modelId: string;
  displayName: string;
  contextWindow?: number;
  maxTokens?: number;
};

export type ModelListProbe = {
  complete: boolean;
  url: string;
  status: number;
  models: DiscoveredModel[];
};

export type DiscoveryAttempt = {
  baseUrl: string;
  discoveryStyle: DiscoveryStyle;
  url: string;
  status?: number;
  error?: string;
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstPositiveInteger(
  row: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): number | undefined {
  if (!row) return undefined;
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

function reportedContextWindow(row: Record<string, unknown> | null): number | undefined {
  return (
    firstPositiveInteger(row, [
      "max_model_len",
      "context_window",
      "context_length",
      "inputTokenLimit",
      "contextWindow",
    ]) ?? firstPositiveInteger(asRecord(row?.meta), ["n_ctx"])
  );
}

function reportedMaxTokens(row: Record<string, unknown> | null): number | undefined {
  return firstPositiveInteger(row, [
    "max_output_tokens",
    "max_tokens",
    "outputTokenLimit",
    "maxTokens",
  ]);
}

function dedupeSort(models: DiscoveredModel[]): DiscoveredModel[] {
  const seen = new Map<string, DiscoveredModel>();
  for (const model of models) {
    if (model.modelId && !seen.has(model.modelId)) seen.set(model.modelId, model);
  }
  return [...seen.values()]
    .sort((left, right) => left.modelId.localeCompare(right.modelId))
    .slice(0, MAX_MODELS);
}

export function normalizeModelList(style: string | undefined, body: unknown): DiscoveredModel[] {
  const record = asRecord(body);
  if (style === "google_generative_ai" || style === "google_models") {
    const models = Array.isArray(record?.models) ? record.models : [];
    return dedupeSort(
      models.flatMap((entry) => {
        const item = asRecord(entry);
        const rawName = typeof item?.name === "string" ? item.name : "";
        const modelId = rawName.replace(/^models\//, "");
        if (!modelId) return [];
        const displayName =
          typeof item?.displayName === "string" && item.displayName ? item.displayName : modelId;
        const contextWindow = reportedContextWindow(item);
        const maxTokens = reportedMaxTokens(item);
        return [
          {
            modelId,
            displayName,
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
          },
        ];
      }),
    );
  }
  const rows = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(body)
      ? body
      : Array.isArray(record?.models)
        ? record.models
        : [];
  return dedupeSort(
    rows.flatMap((entry) => {
      const item = asRecord(entry);
      const modelId =
        typeof item?.id === "string" && item.id
          ? item.id
          : typeof item?.slug === "string"
            ? item.slug
            : "";
      if (!modelId) return [];
      const displayName =
        typeof item?.display_name === "string" && item.display_name ? item.display_name : modelId;
      const contextWindow = reportedContextWindow(item);
      const maxTokens = reportedMaxTokens(item);
      return [
        {
          modelId,
          displayName,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        },
      ];
    }),
  );
}

function modelListIsComplete(style: string | undefined, body: unknown): boolean {
  const record = asRecord(body);
  if (
    record &&
    (record.has_more === true ||
      record.hasMore === true ||
      record.nextPageToken ||
      record.next_page_token ||
      record.next_page ||
      record.next ||
      record.partial === true ||
      record.truncated === true ||
      asRecord(record.links)?.next ||
      asRecord(record.pagination)?.next ||
      asRecord(record.pagination)?.has_more)
  ) {
    return false;
  }
  const rows = Array.isArray(body)
    ? body
    : Array.isArray(record?.data)
      ? record.data
      : Array.isArray(record?.models)
        ? record.models
        : [];
  if (rows.length === 0) return false;
  const total = record?.total ?? record?.total_count ?? asRecord(record?.pagination)?.total;
  if (typeof total === "number" && total > rows.length) return false;
  return rows.every(
    (row) =>
      normalizeModelList(
        style,
        style === "google_models" || style === "google_generative_ai"
          ? { models: [row] }
          : { data: [row] },
      ).length === 1,
  );
}

function withCustomHeaders(
  base: Record<string, string>,
  extra?: Record<string, string>,
): Record<string, string> {
  if (!extra) return base;
  const next = { ...base };
  for (const [rawKey, rawValue] of Object.entries(extra)) {
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (!key || !value || key.includes("\r") || key.includes("\n") || value.includes("\r") || value.includes("\n")) {
      continue;
    }
    const lower = key.toLowerCase();
    if (RESERVED_DISCOVERY_HEADERS.has(lower)) continue;
    for (const existing of Object.keys(next)) {
      if (existing.toLowerCase() === lower) delete next[existing];
    }
    next[key] = value;
  }
  return next;
}

export function modelListRequest(opts: {
  baseUrl: string;
  apiKey?: string;
  apiStyle?: string;
  discoveryStyle?: DiscoveryStyle;
  headers?: Record<string, string>;
}): { url: string; headers: Record<string, string> } {
  const apiKey = opts.apiKey ?? "";
  const discoveryStyle = opts.discoveryStyle ?? discoveryStyleForApiStyle(opts.apiStyle);
  const path = discoveryProbeUrl(opts.baseUrl, discoveryStyle);
  if (discoveryStyle === "google_models") {
    const params = new URLSearchParams({ pageSize: "1000" });
    if (apiKey) params.set("key", apiKey);
    return { url: `${path}?${params}`, headers: withCustomHeaders({}, opts.headers) };
  }
  if (discoveryStyle === "anthropic_models") {
    return {
      url: `${path}?limit=1000`,
      headers: withCustomHeaders(
        {
          ...(apiKey ? { "x-api-key": apiKey } : {}),
          "anthropic-version": "2023-06-01",
        },
        opts.headers,
      ),
    };
  }
  return {
    url: path,
    headers: withCustomHeaders(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, opts.headers),
  };
}

function originOf(value: string): string | undefined {
  try {
    return new URL(value.trim()).origin;
  } catch {
    return undefined;
  }
}

export async function probeModelList(
  fetchFn: FetchLike,
  opts: {
    baseUrl: string;
    apiKey?: string;
    apiStyle?: string;
    discoveryStyle?: DiscoveryStyle;
    headers?: Record<string, string>;
    allowOrigin?: string;
    signal: AbortSignal;
  },
): Promise<ModelListProbe> {
  const request = modelListRequest(opts);
  const allowOrigin = opts.allowOrigin ?? originOf(opts.baseUrl);
  if (allowOrigin && originOf(request.url) !== allowOrigin) {
    throw new Error("model list request refused: it left the configured origin");
  }
  let url = request.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchFn(url, {
      headers: request.headers,
      signal: opts.signal,
      redirect: "manual",
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      const next = new URL(location, url);
      if (allowOrigin && next.origin !== allowOrigin) {
        throw Object.assign(
          new Error("model list redirect refused: it left the configured origin"),
          { status: res.status },
        );
      }
      url = next.toString();
      continue;
    }
    if (!res.ok) {
      throw Object.assign(new Error(`model list request failed (${res.status})`), { status: res.status });
    }
    const body: unknown = await res.json();
    const style = opts.discoveryStyle ?? opts.apiStyle;
    return {
      url,
      status: res.status,
      models: normalizeModelList(style, body),
      complete:
        res.status !== 206 &&
        !/rel="?next/i.test(res.headers.get("link") ?? "") &&
        modelListIsComplete(style, body),
    };
  }
  throw new Error("model list request followed too many redirects");
}

export async function probeProviderEndpoint(
  fetchFn: FetchLike,
  opts: Parameters<typeof probeModelList>[1],
): Promise<ModelListProbe> {
  try {
    return await probeModelList(fetchFn, opts);
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    const discoveryStyle = opts.discoveryStyle ?? discoveryStyleForApiStyle(opts.apiStyle);
    if (status !== 404 || discoveryStyle !== "anthropic_models") throw error;
    const base = opts.baseUrl.trim().replace(/\/+$/, "");
    const root = base.endsWith("/v1") ? base : `${base}/v1`;
    const requestUrl = `${root}/messages`;
    const allowOrigin = opts.allowOrigin ?? originOf(opts.baseUrl);
    if (allowOrigin && originOf(requestUrl) !== allowOrigin) {
      throw new Error("message endpoint request refused: it left the configured origin");
    }
    const response = await fetchFn(requestUrl, {
      method: "OPTIONS",
      signal: opts.signal,
      redirect: "manual",
    });
    if (!response.ok) {
      throw Object.assign(new Error(`message endpoint probe failed (${response.status})`), {
        status: response.status,
      });
    }
    return { url: requestUrl, status: response.status, models: [], complete: false };
  }
}

export async function probeDiscoveryCandidates(
  fetchFn: FetchLike,
  opts: {
    origin: string;
    candidates: readonly EndpointCandidate[];
    apiKey?: string;
    headers?: Record<string, string>;
  },
): Promise<{
  outcome?: {
    models: DiscoveredModel[];
    complete: boolean;
    effectiveBaseUrl: string;
    discoveryStyle: DiscoveryStyle;
    apiStyleHint?: CatalogApiStyle;
    evidenceType: string;
  };
  attempts: DiscoveryAttempt[];
}> {
  const deadline = Date.now() + DISCOVERY_SWEEP_BUDGET_MS;
  const attempts: DiscoveryAttempt[] = [];
  for (const candidate of opts.candidates) {
    const remaining = Math.min(DISCOVERY_TIMEOUT_MS, deadline - Date.now());
    const attempt: DiscoveryAttempt = {
      baseUrl: candidate.baseUrl,
      discoveryStyle: candidate.discoveryStyle,
      url: candidate.baseUrl,
    };
    attempts.push(attempt);
    if (remaining <= 0) {
      attempt.error = "sweep budget exhausted";
      continue;
    }
    const candidateOrigin = originOf(candidate.baseUrl);
    if (!candidateOrigin) {
      attempt.error = "invalid base URL";
      continue;
    }
    if (candidateOrigin !== opts.origin) {
      attempt.error = "refused: candidate left the configured origin";
      continue;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const result = await probeModelList(fetchFn, {
        baseUrl: candidate.baseUrl,
        apiKey: opts.apiKey,
        discoveryStyle: candidate.discoveryStyle,
        headers: opts.headers,
        allowOrigin: opts.origin,
        signal: controller.signal,
      });
      attempt.url = result.url;
      attempt.status = result.status;
      if (result.models.length === 0) {
        attempt.error = "the endpoint published no models";
        continue;
      }
      return {
        outcome: {
          models: result.models,
          complete: result.complete,
          effectiveBaseUrl: candidate.baseUrl,
          discoveryStyle: candidate.discoveryStyle,
          ...(candidate.apiStyleHint ? { apiStyleHint: candidate.apiStyleHint } : {}),
          evidenceType: candidate.evidence.type,
        },
        attempts,
      };
    } catch (error) {
      attempt.error = error instanceof Error ? error.message : String(error);
      const status = (error as { status?: unknown }).status;
      if (typeof status === "number") attempt.status = status;
    } finally {
      clearTimeout(timer);
    }
  }
  return { attempts };
}
