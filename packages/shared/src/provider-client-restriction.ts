/**
 * Recognize a provider's explicit client restriction without interpreting
 * arbitrary authorization failures. Only a fixed, non-secret code is retained.
 */
const MAX_CLIENT_RESTRICTION_BODY_CHARS = 64 * 1024;
export const CLIENT_ATTESTATION_DENIED = "client_attestation_denied";
export function isProviderClientRestriction(
  code: string | null | undefined,
  message: string | null | undefined,
  details?: unknown,
): boolean {
  if (code !== "PROVIDER_UNAUTHORIZED") return false;
  const metadata = details && typeof details === "object" && !Array.isArray(details)
    ? details as { providerStatus?: unknown; providerCode?: unknown }
    : undefined;
  if (metadata?.providerStatus !== undefined && metadata.providerStatus !== 403) return false;
  if (metadata?.providerStatus === 403 && metadata.providerCode === CLIENT_ATTESTATION_DENIED) return true;
  // pi-ai often flattens the response into "Provider API error (403): {…}".
  // Parse the response body rather than matching a code mentioned in prose.
  const raw = message?.trim() ?? "";
  // Bound work on a possibly large upstream response; structured metadata
  // was checked before this limit. Never persist the full response.
  if (raw.length > MAX_CLIENT_RESTRICTION_BODY_CHARS) return false;
  // Only match whitespace after a separator when the separator is present.
  // Otherwise two overlapping whitespace repetitions can backtrack quadratically.
  const prefixed = raw.match(/^(?:[^\r\n{}]{1,120} API error \(403\)|(?:HTTP\s+)?403|Error code:\s*403)\s*(?:[:\-]\s*)?(\{[\s\S]*\})$/i);
  const body = prefixed?.[1] ?? (metadata?.providerStatus === 403 && raw.startsWith("{") ? raw : undefined);
  if (!body) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const value = parsed as { code?: unknown; error?: unknown };
    return value.code === CLIENT_ATTESTATION_DENIED || (
      value.error !== null && typeof value.error === "object" &&
      !Array.isArray(value.error) &&
      (value.error as { code?: unknown }).code === CLIENT_ATTESTATION_DENIED
    );
  } catch {
    return false;
  }
}
