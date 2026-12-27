import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { classifyAgentError } from "./agent-errors.js";

const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 30_000;
const MAX_ERROR_BYTES = 16 * 1024;
const PRE_DELIVERY_CODES = new Set([
  "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);
const STREAM_MEDIA_TYPES = new Set([
  "text/event-stream", "application/x-ndjson", "application/json-seq", "application/vnd.amazon.eventstream",
]);

// Fetch can follow a redirect before surfacing a connection error. Observe
// Undici's send boundary without changing the route, dispatcher, or redirect
// behavior. The same channels are used by native Node fetch and npm Undici.
const fetchAttempt = new AsyncLocalStorage<{ sent: boolean }>();
const requestAttempts = new WeakMap<object, { sent: boolean }>();
const requestCreated = channel("undici:request:create");
const sendingHeaders = channel("undici:client:sendHeaders");
let activeAttempts = 0;

function requestObject(message: unknown): object | undefined {
  if (message && typeof message === "object" && "request" in message &&
      message.request && typeof message.request === "object") return message.request;
  return undefined;
}

function trackRequest(message: unknown): void {
  const attempt = fetchAttempt.getStore();
  const request = requestObject(message);
  if (attempt && request) requestAttempts.set(request, attempt);
}

function markSent(message: unknown): void {
  const request = requestObject(message);
  const attempt = request && requestAttempts.get(request);
  if (attempt) attempt.sent = true;
}

async function observeDelivery(attempt: { sent: boolean }, start: () => Promise<Response>): Promise<Response> {
  if (activeAttempts++ === 0) {
    requestCreated.subscribe(trackRequest);
    sendingHeaders.subscribe(markSent);
  }
  try {
    return await fetchAttempt.run(attempt, start);
  } finally {
    if (--activeAttempts === 0) {
      requestCreated.unsubscribe(trackRequest);
      sendingHeaders.unsubscribe(markSent);
    }
  }
}

function wasNotDelivered(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || isAbort(error) || depth > 4) return false;
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every((cause: unknown) => wasNotDelivered(cause, depth + 1));
  }
  if ("code" in error) return typeof error.code === "string" && PRE_DELIVERY_CODES.has(error.code);
  return wasNotDelivered(error.cause, depth + 1);
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function snapshotReplayableBody(input: Request | undefined, init?: RequestInit): BodyInit | null | undefined | false {
  const body = init?.body;
  // A Request's body is already a stream, even if built from a string.
  if (body == null) return input?.body != null ? false : body;
  if (typeof body === "string" || body instanceof Blob) return body;
  try {
    // Snapshot the bytes once. In particular, Codex SSE uses compressed bytes.
    if (body instanceof ArrayBuffer) return body.slice(0);
    if (ArrayBuffer.isView(body) && body.buffer instanceof ArrayBuffer) {
      return new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice();
    }
  } catch {
    // Detached buffers cannot be snapshotted. Preserve the original fetch outcome.
  }
  // Do not clone undrained streams, mutable form data, or unknown body types.
  return false;
}

function retryAfterMs(headers: Headers): number {
  const value = headers.get("retry-after")?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Do not let Date.parse interpret malformed values (such as "1.5") as dates.
  if (!/^[a-z]{3,9}, \d{2}[ -][a-z]{3}[ -]\d{2,4} \d{2}:\d{2}:\d{2} GMT$/i.test(value) &&
      !/^[a-z]{3} [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/i.test(value)) return 0;
  const date = Date.parse(value.endsWith("GMT") ? value : `${value} GMT`);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

function waitForBackoff(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function authorizeRetry(check: () => Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const authorized = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return check();
    });
    await Promise.race([aborted, authorized]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// Inspect only a bounded copy. The adapter still owns the original error body.
async function inspectRateLimit(response: Response, signal: AbortSignal): Promise<"retry" | "terminal" | "unknown"> {
  if (!response.body) return "retry";
  if (Number(response.headers.get("content-length")) > MAX_ERROR_BYTES) return "unknown";
  const reader = response.clone().body!.getReader();
  let expired = false;
  const cancel = () => {
    expired = true;
    void reader.cancel().catch(() => undefined);
  };
  const timer = setTimeout(cancel, 1000);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (expired) return "unknown";
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ERROR_BYTES) {
        cancel();
        return "unknown";
      }
      text += decoder.decode(value, { stream: true });
    }
    const classified = classifyAgentError({ status: 429, errorMessage: text + decoder.decode() });
    return classified.retriable ? "retry" : "terminal";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function canRetryRateLimit(response: Response): boolean {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return response.status === 429 && !response.redirected && !response.bodyUsed && !response.body?.locked &&
    !STREAM_MEDIA_TYPES.has(mediaType ?? "");
}

/** Only replays a model request before any model output is handed to pi-ai.
 * Keep this below the model loop, with adapter retries disabled. The parent
 * signal is the total run deadline, including waits and permission checks. */
export function pluginAgentRetryFetch(
  base: typeof fetch | undefined,
  signal: AbortSignal,
  beforeRetry: () => Promise<void>,
  onRetry: () => void,
  onFailure?: (status: number, terminal?: boolean) => void,
): typeof fetch {
  return async (input, init) => {
    // A provider using npm Undici can pass its own Request class rather than
    // global Request. Preserve its signal and do not replay its body stream.
    const inputRequest = typeof input === "string" || input instanceof URL ? undefined : input;
    const inputSignal = init?.signal === undefined ? inputRequest?.signal : init.signal;
    const requestSignal = inputSignal && inputSignal !== signal ? AbortSignal.any([signal, inputSignal]) : signal;
    requestSignal.throwIfAborted();
    const body = snapshotReplayableBody(inputRequest, init);
    const requestInit = { ...init, ...(body !== false && body != null ? { body } : {}), signal: requestSignal };
    for (let attempt = 0; ; attempt++) {
      requestSignal.throwIfAborted();
      const delivery = { sent: false };
      let response: Response | undefined;
      try {
        // Use the adapter's current global fallback, including the host proxy
        // patches. If a provider supplies a more specific route, keep it.
        const send = () => base ? base(input, requestInit) : globalThis.fetch(input, requestInit);
        response = body === false ? await send() : await observeDelivery(delivery, send);
      } catch (error) {
        requestSignal.throwIfAborted();
        if (isAbort(error)) throw error;
        if (attempt >= MAX_RETRIES || body === false || delivery.sent || !wasNotDelivered(error)) {
          onFailure?.(0);
          throw error;
        }
      }
      if (requestSignal.aborted) {
        discard(response);
        requestSignal.throwIfAborted();
      }
      const rateLimit = response && canRetryRateLimit(response) ? await inspectRateLimit(response, requestSignal) : undefined;
      if (requestSignal.aborted) {
        discard(response);
        requestSignal.throwIfAborted();
      }
      if (response && rateLimit === "terminal") {
        onFailure?.(429, true);
        return response;
      }
      if (response && (attempt >= MAX_RETRIES || body === false || rateLimit !== "retry")) {
        if (!response.ok) onFailure?.(response.status);
        return response;
      }
      const backoff = 1000 * 2 ** attempt;
      const delay = Math.max(backoff + Math.floor(Math.random() * backoff / 10), response ? retryAfterMs(response.headers) : 0);
      if (delay > MAX_RETRY_WAIT_MS && response) {
        // Do not shorten Retry-After or consume the run deadline waiting for it.
        onFailure?.(response.status);
        return response;
      }
      discard(response);
      await waitForBackoff(delay, requestSignal);
      await authorizeRetry(beforeRetry, requestSignal);
      requestSignal.throwIfAborted();
      onRetry();
    }
  };
}

function discard(response: Response | undefined): void {
  // The body is no longer a result of this fetch. A racing abort or network
  // failure can already have errored it; do not wait on stream cancellation.
  void response?.body?.cancel().catch(() => undefined);
}
