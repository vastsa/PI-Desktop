import type { Api, AssistantMessage, Context, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ProviderRetryRule } from "@pi-desktop/shared";
import { classifyAgentError } from "./agent-errors.js";
import { providerRequestFetch, type RuntimeProviderConfig } from "./provider-binding.js";
import {
  captureProviderResponse,
  classifyProviderError,
  isTransientProviderRetryCode,
  matchesAdditionalProviderRetry,
  type ProviderResponseSnapshot,
} from "./provider-retry.js";
import { withProviderFetchFailure, type ProviderFetchFailure } from "./provider-transport-recovery.js";
import { RetryOutage, type RetryWaitActivity } from "./retry-outage.js";

/** Supplied only for automatic checkpoints in an infinite-retry turn. */
export type AutomaticSummaryRetry = {
  provider: Pick<RuntimeProviderConfig, "id" | "authKind">;
  sessionId: string;
  turnId?: string;
  parentToolCallId?: string;
  providerRetryRules?: readonly ProviderRetryRule[];
  onWait?: (activity: RetryWaitActivity) => void;
  onResume?: () => void;
};

function summaryFailure(cause: unknown, status?: number) {
  const classified = classifyProviderError(cause, status);
  // A flattened 402 body can look like a generic transient error. Never
  // promote a local, abort, quota or context decision using the HTTP status.
  if (!classified.retriable || classified.details?.origin === "host" || classified.details?.origin === "local" ||
      status === undefined || status < 400 || status === classified.details?.providerStatus) {
    return classified;
  }
  const http = classifyAgentError({ status });
  return { ...classified, code: http.code, retriable: http.retriable, details: { ...classified.details, providerStatus: status } };
}

/** One prompt, including one chunk or one correction, never the checkpoint or tool round. */
export async function completeAutomaticSummary(
  models: Models,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  retry: AutomaticSummaryRetry,
): Promise<AssistantMessage> {
  const { provider, sessionId, turnId, parentToolCallId } = retry;
  const { signal } = options;
  const outage = new RetryOutage(() => ({
    kind: "summary", infinite: true, sessionId, turnId, parentToolCallId, providerId: provider.id, modelId: model.id,
  }), retry.onWait);
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) {
      outage.stopped("cancelled");
      signal.throwIfAborted();
    }
    outage.beginAttempt(context.messages.length);
    let response: ProviderResponseSnapshot | undefined;
    let failure: ProviderFetchFailure | undefined;
    const fetch = captureProviderResponse(options.fetch, (http, bytes, failed) => {
      response = http;
      failure = failed;
      outage.capture(http, bytes, failed);
    });
    let result: AssistantMessage | undefined;
    let cause: unknown;
    try {
      result = await models.completeSimple(model, context, {
        ...options,
        maxRetries: 0,
        fetch: providerRequestFetch(model.api, fetch, provider.authKind),
        onResponse: (http, requestModel) => {
          // Some adapters cannot accept custom fetch. Prefer its complete
          // headers when both callbacks observe the same HTTP response.
          if (!response) {
            response = http;
            outage.capture(http);
          }
          return options.onResponse?.(http, requestModel);
        },
      });
      cause = result;
    } catch (error) {
      cause = error;
    }
    if (result?.content.length) outage.observedOutput();
    if (signal?.aborted || result?.stopReason === "aborted") {
      outage.stopped("cancelled");
      if (result) return result;
      throw cause;
    }
    if (result && result.stopReason !== "error") {
      outage.succeeded();
      return result;
    }
    const status = response?.status;
    const error = withProviderFetchFailure(summaryFailure(cause, status), failure);
    const transient = error.retriable && error.details?.origin !== "host" && error.details?.origin !== "local" &&
      (error.code === "PROVIDER_RATE_LIMITED" || isTransientProviderRetryCode(error.code));
    if (!transient && !matchesAdditionalProviderRetry(error, retry.providerRetryRules, provider.id, status)) {
      if (error.code === "TURN_ABORTED") {
        outage.stopped("cancelled");
        if (result) return { ...result, stopReason: "aborted" };
        throw new DOMException("Request aborted", "AbortError");
      }
      outage.stopped("terminal", error);
      if (result) return result;
      throw cause;
    }
    const phase = result?.content.length || (status !== undefined && status < 400) || error.code === "STREAM_FAILED"
      ? "stream" : "request";
    try {
      await outage.wait({ error, phase, attempt, headers: response?.headers, signal });
    } catch (error) {
      outage.stopped(signal?.aborted ? "cancelled" : "terminal");
      throw error;
    } finally {
      retry.onResume?.();
    }
  }
}
