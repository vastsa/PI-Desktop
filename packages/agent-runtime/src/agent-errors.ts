/**
 * Provider/model error classification for the agent path.
 *
 * pi-ai folds provider failures into `errorMessage` strings (often
 * "<status>: <body>") and SDK error objects carry the HTTP status under
 * shape-specific fields, so classification probes structured fields first and
 * falls back to message keywords. Used by both the stream (stopReason
 * "error") and the rejected-promise paths.
 */

import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";
import { CLIENT_ATTESTATION_DENIED, ErrorCodes, isCertificateVerificationError, isProviderClientRestriction } from "@pi-desktop/shared";
import {
  isDeterministicJsRuntimeError,
  jsRuntimeErrorName,
  TYPE_ERR_PREFIX,
  UNSUPPORTED_ADAPTER_OPTION_PATTERN,
} from "./client-request-errors.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import { LocalContextLimitError } from "./model-request-context.js";

/** Internal marker: survive diagnostic spreads without changing serialized errors. */
export const CLIENT_REQUEST_FAILURE = Symbol("clientRequestFailure");

export type ClassifiedAgentError = {
  [CLIENT_REQUEST_FAILURE]?: true;
  code: string;
  message: string;
  retriable: boolean;
  /** Safe, low-cardinality diagnostics for logs and the error details panel. */
  details?: Record<string, unknown>;
  /** Local-only original failure; non-enumerable so UI/JSON never receives it. */
  cause?: unknown;
};

/** Keep envelopes/persisted rows small; provider bodies can be huge. */
const MAX_ERROR_MESSAGE_CHARS = 600;

const NETWORK_PATTERN =
  /E(?:CONN(?:REFUSED|RESET|ABORTED)|(?:NET|HOST)UNREACH|NOTFOUND|AI_AGAIN|TIMEDOUT|PIPE)|UND_ERR|fetch failed|failed to fetch|network(?:\s?error| request failed)|error sending request for url\b|other side closed|reset by peer|socket (?:hang up|closed|reset|unavailable|disconnected|error|connection\b)|connection (?:was )?(?:closed|lost|reset|error|refused|abort)|dns/i;

const WEBKIT_FETCH_FAILURE_PATTERN = /^(?:TypeError:\s*)?load failed(?:\s*:.*)?$/i;

const CONTEXT_PATTERN =
  /context[ _-]?length|maximum context|context window|too many tokens|prompt is too long|input token count|exceeds the (?:maximum|model)|token limit/i;

/**
 * Rate limiting worded without a 429. Probed before overflow wording: Bedrock
 * reports its tokens-per-minute throttle as "Throttling error: Too many tokens,
 * please wait before trying again.", which `CONTEXT_PATTERN` would otherwise
 * read as an overflow (pi-ai's `isContextOverflow` excludes it the same way).
 *
 * A bare `quota` must not be included. It also matches account and filesystem
 * exhaustion ("monthly spending quota", "credit quota is exhausted", "Billing
 * quota exceeded", "disk quota exceeded"). Explicit exhaustion codes and
 * phrases are checked before this matcher, while generic `quota exceeded`
 * wording remains eligible for throughput-rate-limit retries.
 */
const RATE_LIMIT_PATTERN =
  /rate.?limit|too many requests|quota.?exceeded|overloaded|throttl/i;

/**
 * Billing, spending, credit, and disk exhaustion are terminal, including
 * OpenAI's `insufficient_quota` type, OpenRouter-style "insufficient credits"
 * / "requires more credits" / "Payment Required" wording, DeepSeek /
 * SiliconFlow / MiniMax "Insufficient Balance" / "account balance is
 * insufficient", Volcengine Ark `AccountOverdueError` / "overdue balance" /
 * "account has an overdue", and explicit 429 error codes. Anthropic's
 * "credit balance is too low" and DashScope's `Arrearage` code, or
 * "Access denied" paired with "account is in good standing", are the same
 * terminal exhaustion. Checked before the status table because those
 * conditions do not recover by backing off, including when a gateway
 * labels them HTTP 429. Generic "quota exceeded" wording remains eligible
 * for rate-limit classification below. A bare "credits", "balance",
 * "overdue", "account", "forbidden", "Access denied", or "account is in
 * good standing" is not exhaustion, and "insufficient credentials" must
 * not match it either. HTTP 402 is terminal in the status table even when
 * the body omits these phrases.
 */
const EXHAUSTED_QUOTA_CODE_PATTERN =
  /\b(?:insufficient_quota|credit_balance_exhausted|(?:organization_(?:spend|usage)|project_spend)_limit_exceeded|(?:FreeUsageLimit|AccountOverdue)Error|Arrearage)\b/i;

/**
 * Zhipu/Z.ai (open.bigmodel.cn) error code 1308: the plan usage limit is
 * reached. It arrives as HTTP 429 but resets after hours, so it is terminal
 * like pi-ai 1.5 treats it. Only a JSON `code` field matches; a bare 1308 in
 * a byte count or request id does not.
 */
const ZHIPU_USAGE_LIMIT_PATTERN = /"code"\s*:\s*"?1308(?![0-9])/;

const EXHAUSTED_QUOTA_MESSAGE_PATTERN =
  /\b(?:(?:billing|spending|credit|disk)\s+quotas?|(?:organization|project)\s+spend\s+limit\s+(?:reached|exceeded)|quota\b.{0,100}\b(?:plan|billing)|insufficient\s+(?:credits|balance)|balance\s+is\s+insufficient|requires\s+more\s+credits|payment\s+required|credit\s+balance\s+is\s+too\s+low|Arrearage|access\s+denied\b.{0,80}\baccount\s+is\s+in\s+good\s+standing|overdue\s+balance|account\s+has\s+an\s+overdue)\b/i;

/**
 * Whether a provider message reports a context overflow.
 *
 * The runtime decides overflow *recovery* with pi-ai's `isContextOverflow`, so
 * the classifier asks the same question first; otherwise a provider whose
 * wording only pi-ai knows (DashScope/Qwen "Range of input length", z.ai
 * "Prompt exceeds max length", xAI "maximum prompt length", Groq, llama.cpp,
 * Bedrock "Input is too long for requested model") is recovered as an overflow
 * but reported, and retried by delegates, as a generic provider error.
 * `CONTEXT_PATTERN` keeps the wording this classifier already accepted. Only
 * the message text is consulted: no provider id, usage, or context window, so
 * pi-ai's silent-overflow and provider-specific bodyless checks stay with the
 * runtime, which has those facts.
 */
function isContextOverflowMessage(message: string): boolean {
  const probe = {
    role: "assistant",
    stopReason: "error",
    errorMessage: message,
  } as AssistantMessage;
  return isContextOverflow(probe) || CONTEXT_PATTERN.test(message);
}

const STREAM_TERMINATION_PATTERN =
  /\bterminated\b|stream ended without finish_reason|premature(?:ly)?\s+(?:close[ds]?|ended)|(?:stream|response).*(?:closed|interrupted)|\bstream aborted\b|aborted the stream/i;

/**
 * User-Stop wording the runtime and AbortError actually emit (`Request
 * aborted`, `The operation was aborted`, `Turn aborted …`). Do not widen this
 * to `\babort`: socket and stream failures ("software caused connection
 * abort", "connection aborted", "stream aborted") contain the same stem and
 * must stay retriable network or stream errors instead of `TURN_ABORTED`.
 */
const TURN_ABORTED_MESSAGE_PATTERN =
  /\b(?:request aborted|the operation was aborted|turn aborted)\b/i;

function redactSensitiveErrorText(message: string): string {
  return message
    .replace(
      /(["']?(?:authorization["']?\s*[:=]\s*["']?\s*bearer\s+|(?:api[_-]?key|access[_-]?token|password)["']?\s*[:=]\s*["']?))[^"',}\s]+/gi,
      "$1[REDACTED]",
    )
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

const STATUS_PATTERNS = [
  /^\s*[a-z][a-z0-9_.-]*:\s*<(\d{3})>/i,
  /^\s*(\d{3})\b/,
  // OpenAI Node/Python SDK: "Error code: 402 - …" (anchored, word-bounded).
  /^\s*error\s+code\s*:\s*(\d{3})\b/i,
  /\((\d{3})\)/,
  /status(?: code)?[ :]+(\d{3})\b/i,
];

function extractStatus(err: unknown, message: string, skipLooseMessageProbes = false): number | undefined {
  let current: any = err;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (typeof current.statusCode === "number") return current.statusCode;
    if (typeof current.status === "number") return current.status;
    // A local JS runtime error wrapping an upstream error must not inherit `.cause.status`.
    if (jsRuntimeErrorName(current) !== undefined) break;
    current = current.cause;
  }
  const limit = skipLooseMessageProbes ? 3 : STATUS_PATTERNS.length;
  for (let i = 0; i < limit; i += 1) {
    const match = message.match(STATUS_PATTERNS[i]);
    if (match) {
      const status = Number(match[1]);
      if (isHttpErrorStatus(status)) return status;
    }
  }
  return httpStatusFromJsonErrorBody(message);
}

/** Integer HTTP error status. Numeric strings and out-of-range codes are not. */
function isHttpErrorStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Read an HTTP status from a JSON error body when `error.code` or RPC `status` matches. */
function httpStatusFromJsonErrorBody(message: string): number | undefined {
  const trimmed = message.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (isRecord(parsed.error) && isHttpErrorStatus(parsed.error.code)) return parsed.error.code;
  if (isHttpErrorStatus(parsed.code) && typeof parsed.status === "string" && /^[A-Z][A-Z0-9_]*$/.test(parsed.status)) {
    return parsed.code;
  }
  return undefined;
}

const isNetworkText = (text: string): boolean =>
  NETWORK_PATTERN.test(text) || WEBKIT_FETCH_FAILURE_PATTERN.test(text.trim());

function hasNetworkCause(err: unknown, message: string): boolean {
  if (isNetworkText(message)) return true;
  let current: any = err;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const code = typeof current.code === "string" ? current.code : "";
    const msg = current instanceof Error ? current.message : "";
    if (NETWORK_PATTERN.test(code) || isNetworkText(msg)) return true;
    current = current.cause;
  }
  return false;
}

const isSafeNetworkCode = (value: unknown): value is string =>
  typeof value === "string" && SAFE_NETWORK_CODE_PATTERN.test(value);

function extractErrorCode(err: unknown): string | number | undefined {
  let current: any = err;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (isSafeNetworkCode(current.errorCode)) return current.errorCode;
    if (typeof current.code === "number") {
      return Number.isSafeInteger(current.code) ? current.code : undefined;
    }
    if (isSafeNetworkCode(current.code)) return current.code;
    current = current.cause;
  }
  return undefined;
}

/**
 * Coarse transport layer behind a `NETWORK_ERROR`. Deliberately low-cardinality:
 * it answers "which layer failed" — name lookup, TLS handshake, connect, a
 * timeout, a connection that opened and then died, the proxy — without
 * inventing a user-visible error code per cause (and therefore without an i18n
 * string per cause).
 */
export type NetworkFailureCategory =
  | "dns"
  | "tls"
  | "timeout"
  | "refused"
  | "unreachable"
  | "reset"
  | "proxy"
  | "unknown";

export type NetworkFailure = {
  category: NetworkFailureCategory;
  /** errno-style code from the cause chain, e.g. ENOTFOUND or UND_ERR_SOCKET. */
  code?: string;
  /** Node syscall that failed, e.g. getaddrinfo, connect, read. */
  syscall?: string;
  /** Bare hostname only; never a URL, port, path, query or credentials. */
  hostname?: string;
};

/** errno-ish shapes only, so provider/proxy free text can never pass through. */
const SAFE_NETWORK_CODE_PATTERN = /^[a-z0-9_.:-]{1,64}$/i;
const SAFE_NETWORK_SYSCALL_PATTERN = /^[a-z][a-z_]{0,31}$/;
const SAFE_HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const NETWORK_CATEGORY_PATTERNS: ReadonlyArray<
  readonly [RegExp, NetworkFailureCategory]
> = [
  // Anchored on the code so provider body words cannot read as a proxy layer.
  [/(?:^|_)PROXY(?:_|$)|^EPROXY/i, "proxy"],
  [/^(?:ENOTFOUND|EAI_(?:AGAIN|FAIL|NODATA|NONAME))$|^ERR_DNS_/i, "dns"],
  [/(?:^|_)(?:CERT|TLS|SSL)(?:_|$)|^EPROTO$|^UNABLE_TO_|^HPE_/i, "tls"],
  [/^E(?:(?:SOCKET)?TIMEDOUT|TIME)$|TIMEOUT$/i, "timeout"],
  [/^ECONNREFUSED$/i, "refused"],
  [/^E(?:(?:NET|HOST)(?:UNREACH|DOWN)|ADDRNOTAVAIL|NONET)$/i, "unreachable"],
  [/^(?:E(?:CONN(?:RESET|ABORTED)|PIPE)|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_(?:SOCKET|CLOSED))$/i, "reset"],
];

function networkCategoryForCode(
  code: string,
): NetworkFailureCategory | undefined {
  if (isCertificateVerificationError(code)) return "tls";
  for (const [pattern, category] of NETWORK_CATEGORY_PATTERNS) {
    if (pattern.test(code)) return category;
  }
  return undefined;
}

/**
 * A concrete certificate rejection wins over a generic socket/proxy wrapper:
 * retrying cannot repair trust. Otherwise prefer the proxy layer's own code.
 */
function pickNetworkCode(codes: readonly string[]): {
  code?: string;
  category?: NetworkFailureCategory;
} {
  const certificate = codes.find(isCertificateVerificationError);
  if (certificate) return { code: certificate, category: "tls" };
  const proxy = codes.find((candidate) => networkCategoryForCode(candidate) === "proxy");
  if (proxy) return { code: proxy, category: "proxy" };
  for (const candidate of codes) {
    const category = networkCategoryForCode(candidate);
    if (category !== undefined) return { code: candidate, category };
  }
  return { code: codes.find((candidate) => NETWORK_PATTERN.test(candidate)) };
}

/**
 * TLS handshake / certificate wording. Not an API-key rejection: stacks say
 * "mutual TLS authentication failed" and "authentication handshake timed out"
 * for the transport itself.
 */
function isTlsTransportText(text: string): boolean {
  return /certificate|self[- ]signed|(?:^|[^a-z])(?:tls|ssl)(?:[^a-z]|$)|handshake/i.test(
    text,
  );
}

/**
 * Last resort when no errno survived: classify by wording. Order matters —
 * "proxy" outranks the transport wording it usually wraps.
 */
function networkCategoryFromText(text: string): NetworkFailureCategory {
  if (/proxy|tunnel/i.test(text)) return "proxy";
  if (/getaddrinfo|ENOTFOUND|EAI_AGAIN|dns|name resolution/i.test(text)) {
    return "dns";
  }
  if (isTlsTransportText(text) || /EPROTO/i.test(text)) {
    return "tls";
  }
  if (/timed?\s?out|timeout/i.test(text)) return "timeout";
  if (/ECONNREFUSED|connection refused/i.test(text)) return "refused";
  if (/E(?:NET|HOST)UNREACH|no route to host|unreachable/i.test(text)) return "unreachable";
  if (/E(?:CONN(?:RESET|ABORTED)|PIPE)|socket hang up|premature close|reset by peer|connection (?:was )?(?:closed|lost|reset|abort)/i.test(text)) {
    return "reset";
  }
  return "unknown";
}

/** Every field is validated against a strict shape; no raw text is retained. */
function networkDetailFields(network: NetworkFailure): Record<string, unknown> {
  return {
    networkCategory: network.category,
    ...(network.code ? { networkCode: network.code } : {}),
    ...(network.syscall ? { networkSyscall: network.syscall } : {}),
    ...(network.hostname ? { networkHost: network.hostname } : {}),
  };
}

/**
 * Summarize the transport failure behind a network error for the log record and
 * the error details. The cause chain is where node/undici keep the real errno
 * (`fetch failed` alone names nothing), including undici's happy-eyeballs
 * `AggregateError.errors`; pi-ai also flattens causes into `errorMessage`, so a
 * bare "getaddrinfo ENOTFOUND host" string has to yield the same fields.
 */
export function describeNetworkFailure(
  err: unknown,
  message: string,
): NetworkFailure {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let syscall: string | undefined;
  let hostname: string | undefined;

  const visit = (node: unknown, depth: number): void => {
    if (depth > 5 || seen.size > 12) return;
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    const record = node as Record<string, unknown>;
    if (isSafeNetworkCode(record.code)) {
      codes.push(record.code);
    }
    if (
      syscall === undefined &&
      typeof record.syscall === "string" &&
      SAFE_NETWORK_SYSCALL_PATTERN.test(record.syscall)
    ) {
      syscall = record.syscall;
    }
    if (hostname === undefined) {
      for (const key of ["hostname", "host"]) {
        const value = record[key];
        if (typeof value === "string" && SAFE_HOSTNAME_PATTERN.test(value)) {
          hostname = value;
          break;
        }
      }
    }
    visit(record.cause, depth + 1);
    if (Array.isArray(record.errors)) {
      for (const child of record.errors.slice(0, 4)) visit(child, depth + 1);
    }
  };
  visit(err, 0);

  // The message is untrusted provider text, so a candidate must look like an
  // errno (bounded, errno-shaped) before it can be reported; the object chain
  // above is probed first and its codes are kept.
  for (const match of message.matchAll(
    /\b[A-Z][A-Z0-9_]{2,63}\b/g,
  )) {
    if (codes.length >= 16) break;
    if (networkCategoryForCode(match[0]) !== undefined || NETWORK_PATTERN.test(match[0])) {
      codes.push(match[0]);
    }
  }
  if (hostname === undefined) {
    const dnsHost = message.match(
      /(?:ENOTFOUND|EAI_(?:AGAIN|NONAME|FAIL))\s+([A-Za-z0-9][A-Za-z0-9.-]{0,252})/,
    );
    // Message text is untrusted, so require a dotted hostname to avoid bare
    // tokens or `user` truncated from `user:pass@host`.
    if (dnsHost && dnsHost[1].includes(".") && SAFE_HOSTNAME_PATTERN.test(dnsHost[1])) {
      hostname = dnsHost[1];
    }
  }

  const picked = pickNetworkCode(codes);
  return {
    category: picked.category ?? networkCategoryFromText(message),
    ...(picked.code ? { code: picked.code } : {}),
    ...(syscall ? { syscall } : {}),
    ...(hostname ? { hostname } : {}),
  };
}

/**
 * Network diagnosis for a caller that still holds the rejected request's Error.
 *
 * `classifyAgentError` normally sees pi-ai's flattened `errorMessage`, so an
 * errno that only lives in `error.cause` is invisible to it and `fetch failed`
 * collapses to `networkCategory: "unknown"` (issue #234). The fetch wrapper in
 * `provider-retry.ts` is the last layer that still sees the original object, so
 * it describes the cause chain there and hands these validated fields to the
 * runtime. The fields come from `describeNetworkFailure`, so a captured cause is
 * exactly as narrow as a classified one: an errno-shaped code, a lowercase
 * syscall, and a bare hostname — never a URL, port, path, query, or credential.
 */
export function networkFailureDiagnostics(
  err: unknown,
  message: string,
): { category: NetworkFailureCategory; fields: Record<string, unknown> } {
  const network = describeNetworkFailure(err, message);
  return { category: network.category, fields: networkDetailFields(network) };
}

/**
 * Explicit API-key rejection. Safe on HTTP 400/422 as well as on a
 * statusless message: Gemini's `@google/genai` ApiError reports a bad key
 * as 400 `API key not valid` / `API_KEY_INVALID`, and some OpenAI-compatible
 * gateways do the same. OpenAI's own SDK says `Incorrect API key provided`
 * or `API key expired`; Anthropic's Messages API says `invalid x-api-key`.
 * pi-ai often flattens those to a statusless errorMessage, so the wording
 * — not only an HTTP 401 field — must count.
 *
 * Broader words such as "unauthorized" and "permission denied" stay out of
 * this pattern. On a 400 they can describe a bad parameter or a tool
 * argument rather than a rejected credential, so only the statusless path
 * below treats them as an auth failure.
 */
const API_KEY_REJECTION_PATTERN =
  /(?:invalid|incorrect)[ _]api[ _]key|invalid[ _]x-api-key|api[ _]key[ _]expired|api key not valid|API_KEY_INVALID/i;

/**
 * Credential rejection worded without an HTTP status.
 *
 * Bare "authentication" is not enough. Explicit API-key phrases live in
 * `API_KEY_REJECTION_PATTERN`. This pattern keeps the broader
 * "unauthorized" / "permission denied" words, which are only trusted when
 * no status is present. "authentication" counts only beside an API key,
 * bearer token, or credentials — or as a short provider phrase such as
 * "authentication failed". Handshake, TLS/SSL, and certificate text is
 * transport, so it never counts.
 */
const STATUSLESS_CREDENTIAL_PATTERN =
  /unauthorized|permission denied|\bno (?:api key|credentials)(?: provided)? for provider\b/i;

const AUTHENTICATION_WITH_CREDENTIAL_PATTERN =
  /(?:api[-_ ]?key|credentials|bearer).{0,48}\bauthentication\b|\bauthentication\b.{0,48}(?:api[-_ ]?key|credentials|bearer)/i;

function isStatuslessCredentialFailure(message: string): boolean {
  if (API_KEY_REJECTION_PATTERN.test(message) || STATUSLESS_CREDENTIAL_PATTERN.test(message)) {
    return true;
  }
  return (
    !isTlsTransportText(message) &&
    (AUTHENTICATION_WITH_CREDENTIAL_PATTERN.test(message) ||
      /\bauthentication[_ ](?:failed|failure|error)\b/i.test(message))
  );
}

export function classifyAgentError(err: unknown): ClassifiedAgentError {
  const envelope = err !== null && typeof err === "object"
    ? err as Record<string, unknown> : undefined;
  const local = readLocalRequestErrorDetails(err);
  // Cancellation outranks local diagnostics: pi-ai wraps a synchronous AbortError
  // that fired before `signal.aborted` flipped in a LocalRequestError, whose own
  // name says nothing about it, so the marker's preserved cause name is the only
  // trace of the user's Stop — the same field the runtime reads off a settled
  // message.
  const explicitlyAborted =
    (err instanceof Error && err.name === "AbortError") ||
    envelope?.stopReason === "aborted" ||
    local?.causeName === "AbortError";
  if (local && !explicitlyAborted) {
    // Local preparation cannot be repaired by provider retries. Keep the
    // original chain in-process, but never copy its payload/message/stack to UI.
    const classified: ClassifiedAgentError = {
      code: "INTERNAL",
      message: local.message,
      retriable: false,
      details: {
        origin: "local",
        phase: local.phase,
        ...(local.source ? { source: local.source } : {}),
        ...(local.causeName ? { causeName: local.causeName } : {}),
      },
    };
    return Object.defineProperty(classified, "cause", { value: err });
  }
  const envelopeCause =
    envelope?.role === "assistant" ? envelope.cause : undefined;
  const causeMsg =
    envelopeCause instanceof Error && envelopeCause.message.trim()
      ? envelopeCause.message
      : "";
  const envMsg =
    typeof envelope?.errorMessage === "string"
      ? envelope.errorMessage
      : undefined;
  const rawMessage =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : envMsg?.trim()
          ? envMsg
          : causeMsg || (envMsg ?? (envelope?.role === "assistant" ? "provider stream failed" : String(err)));
  const safeMessage = local && explicitlyAborted
    ? "Request aborted" : redactSensitiveErrorText(rawMessage);
  const message =
    safeMessage.length > MAX_ERROR_MESSAGE_CHARS
      ? `${safeMessage.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
      : safeMessage;
  const runtimeErrorSource = envelopeCause !== undefined ? envelopeCause : err;
  const deterministicJsRuntime = isDeterministicJsRuntimeError(
    runtimeErrorSource,
    rawMessage,
  );
  const status = extractStatus(err, rawMessage, deterministicJsRuntime);
  const providerCode = extractErrorCode(err);
  const details: Record<string, unknown> = {
    ...(status !== undefined ? { providerStatus: status } : {}),
    ...(providerCode !== undefined ? { providerCode } : {}),
  };
  const result = (
    code: string,
    retriable: boolean,
    extra?: Record<string, unknown>,
  ): ClassifiedAgentError => {
    const merged = { ...details, ...extra };
    // `extractErrorCode` walks the cause chain, so a network failure usually
    // repeats its own transport errno as `providerCode`. Keep the
    // network-namespaced key and drop the duplicate instead of logging one
    // string twice.
    if (
      merged.networkCode !== undefined &&
      merged.networkCode === merged.providerCode
    ) {
      delete merged.providerCode;
    }
    return {
      code,
      message,
      retriable,
      ...(Object.keys(merged).length > 0 ? { details: merged } : {}),
    };
  };

  // An abort wins over every other classification: a user Stop that lands
  // while a checkpoint is being summarized fails the compaction with an abort
  // cause, and that turn must read as stopped, not as a compaction failure.
  if (
    explicitlyAborted ||
    TURN_ABORTED_MESSAGE_PATTERN.test(rawMessage)
  ) {
    return result("TURN_ABORTED", false);
  }
  if (/CONTEXT_COMPACTION_FAILED/i.test(rawMessage)) {
    // The checkpoint guard fails before any provider request is sent, so the
    // stream timings and last HTTP status of the previous request say nothing
    // about it (#2494).
    return result("CONTEXT_COMPACTION_FAILED", false, { origin: "local" });
  }
  // The hard-limit guard throws `LocalContextLimitError` when automatic
  // compaction is disabled (#2879). The request was never sent, and re-sending
  // the identical prompt cannot shrink the context, so the shared transient
  // retry budget must not claim it. Only the thrown marker grants local
  // origin: provider text that happens to start with the same prefix never
  // does, even when its wording also classifies as an overflow.
  if (err instanceof LocalContextLimitError) {
    return result("CONTEXT_TOO_LARGE", false, { origin: "local" });
  }
  // Deterministic JS runtime errors (incl. SDK "Connection error.: <msg>"
  // wrappers and non-TypeError instances) must not be shadowed by transport,
  // timeout, rate-limit, or stream keyword checks when no HTTP status exists.
  if (status === undefined && deterministicJsRuntime) {
    return { ...result("PROVIDER_ERROR", false), [CLIENT_REQUEST_FAILURE]: true };
  }
  // Network failures never carry an HTTP status; probe before status logic so
  // "fetch failed" causes don't fall through to the generic bucket. The cause
  // chain is summarized as a coarse category plus the transport errno, so the
  // failing layer is identifiable without a user-visible code per layer.
  // Handshake and certificate wording is the same kind of failure when no
  // status is present, even if the text says "authentication".
  const network = describeNetworkFailure(err, rawMessage);
  const certificateFailure = isCertificateVerificationError(network.code);
  if (
    hasNetworkCause(err, rawMessage) ||
    (status === undefined &&
      (certificateFailure || isTlsTransportText(rawMessage)))
  ) {
    return result(
      "NETWORK_ERROR",
      !certificateFailure,
      networkDetailFields(network),
    );
  }

  if (
    providerCode === ErrorCodes.HOST_OVERLOADED ||
    /host RPC capacity is exhausted|HOST_OVERLOADED/i.test(rawMessage)
  ) {
    return result(ErrorCodes.HOST_OVERLOADED, true, { origin: "host" });
  }
  if (
    providerCode === ErrorCodes.HOST_UNAVAILABLE ||
    /host RPC (?:unavailable|timeout)|host-core is unavailable/i.test(rawMessage)
  ) {
    return result(ErrorCodes.HOST_UNAVAILABLE, true, { origin: "host" });
  }

  // The adapter itself refuses how the request was built, so re-sending it
  // produces the identical failure. Probed before the status table so a status
  // some layer attached to the same message cannot re-arm the retry budget.
  if (UNSUPPORTED_ADAPTER_OPTION_PATTERN.test(rawMessage)) {
    return { ...result("PROVIDER_ERROR", false), [CLIENT_REQUEST_FAILURE]: true };
  }

  // These terminal billing/account exhaustion errors can also be HTTP 429.
  // Inspect both the message and structured provider code before the generic
  // 429 retry branch so the rate-limit budget cannot replay them.
  if (
    EXHAUSTED_QUOTA_CODE_PATTERN.test(rawMessage) ||
    EXHAUSTED_QUOTA_MESSAGE_PATTERN.test(rawMessage) ||
    ZHIPU_USAGE_LIMIT_PATTERN.test(rawMessage) ||
    (typeof providerCode === "string" &&
      EXHAUSTED_QUOTA_CODE_PATTERN.test(providerCode))
  ) {
    return result("PROVIDER_ERROR", false);
  }

  if (status !== undefined) {
    if (status === 401 || status === 403) {
      // Extract only the fixed client restriction code before shortening the
      // message. The canonical authorization error and retry policy stay intact.
      if (status === 403 && isProviderClientRestriction("PROVIDER_UNAUTHORIZED", rawMessage, details)) {
        return result("PROVIDER_UNAUTHORIZED", false, { providerCode: CLIENT_ATTESTATION_DENIED });
      }
      return result("PROVIDER_UNAUTHORIZED", false);
    }
    // Payment Required. Credit exhaustion does not recover by re-sending.
    if (status === 402) return result("PROVIDER_ERROR", false);
    if (status === 408) return result("TIMEOUT", true);
    if (status === 413) return result("CONTEXT_TOO_LARGE", false);
    if (status === 429) return result("PROVIDER_RATE_LIMITED", true);
    if (status === 404) return result("MODEL_NOT_CONFIGURED", false);
    // Gateways wrap an upstream context overflow as 500/502/503. Ollama's MLX
    // runner returns HTTP 500 for "input length (N tokens) exceeds the model's
    // maximum context length (M tokens)", which pi-ai's LiteLLM rule does not
    // match ("(M)" or " of M tokens", not "(M tokens)"). Re-sending that prompt
    // fails the same way, so it is terminal. A throttle that also says "too
    // many tokens" stays retryable: `CONTEXT_PATTERN` would undo the rate-limit
    // exclusion inside `isContextOverflow`, and the statusless branch already
    // probes `RATE_LIMIT_PATTERN` first. 400/422 skip that probe because both
    // of their outcomes are terminal.
    if (status >= 500) {
      if (
        !RATE_LIMIT_PATTERN.test(rawMessage) &&
        isContextOverflowMessage(rawMessage)
      ) {
        return result("CONTEXT_TOO_LARGE", false);
      }
      return result("PROVIDER_ERROR", true);
    }
    if (status === 400 || status === 422) {
      if (isContextOverflowMessage(rawMessage)) return result("CONTEXT_TOO_LARGE", false);
      // Only an explicit API-key rejection is a credential failure here.
      // "unauthorized" / "permission denied" stay PROVIDER_ERROR: a 400 often
      // uses those words for a parameter or tool problem, not the key.
      if (API_KEY_REJECTION_PATTERN.test(rawMessage)) {
        return result("PROVIDER_UNAUTHORIZED", false);
      }
      // Malformed request (wrong apiStyle, bad params) — retrying won't help.
      return result("PROVIDER_ERROR", false);
    }
    return result("PROVIDER_ERROR", true);
  }

  if (isStatuslessCredentialFailure(rawMessage)) {
    return result("PROVIDER_UNAUTHORIZED", false);
  }
  if (RATE_LIMIT_PATTERN.test(rawMessage)) {
    return result("PROVIDER_RATE_LIMITED", true);
  }
  if (isContextOverflowMessage(rawMessage)) {
    return result("CONTEXT_TOO_LARGE", false);
  }
  if (/model.{0,20}(not found|does not exist|unknown)|unknown model/i.test(rawMessage)) {
    return result("MODEL_NOT_CONFIGURED", false);
  }
  if (/timeout|timed out/i.test(rawMessage)) {
    return result("TIMEOUT", true);
  }
  if (STREAM_TERMINATION_PATTERN.test(rawMessage)) {
    return result("STREAM_FAILED", true);
  }
  // Remaining TypeErrors (after transport, status, rate-limit, timeout, and
  // explicit stream-termination checks, but before the broad `/stream/i`
  // fallback) fail deterministically. `SyntaxError` stays retryable for
  // truncated/HTML 5xx JSON parse failures.
  if (jsRuntimeErrorName(runtimeErrorSource) || TYPE_ERR_PREFIX.test(rawMessage)) {
    return { ...result("PROVIDER_ERROR", false), [CLIENT_REQUEST_FAILURE]: true };
  }
  if (/stream/i.test(rawMessage)) {
    return result("STREAM_FAILED", true);
  }
  return result("PROVIDER_ERROR", true);
}

/** Preserve already classified runtime failures at the sidecar event boundary. */
export function classifiedRuntimeError(err: unknown) {
  const candidate = err as {
    code?: unknown;
    message?: unknown;
    retriable?: unknown;
    details?: unknown;
    errorCode?: unknown;
  };
  if (
    typeof candidate?.code === "string" &&
    typeof candidate.message === "string" &&
    typeof candidate.retriable === "boolean"
  ) {
    return {
      code: candidate.code,
      message: candidate.message,
      retriable: candidate.retriable,
      ...(candidate.details !== undefined ? { details: candidate.details } : {}),
    };
  }
  const errorCode = candidate?.errorCode;
  if (typeof errorCode === "string") {
    return {
      code: errorCode,
      message: err instanceof Error ? err.message : String(err),
      retriable: false,
    };
  }
  return classifyAgentError(err);
}
