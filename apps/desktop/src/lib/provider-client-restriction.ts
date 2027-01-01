/** Presentation-only recognition of an explicit provider client restriction.
 * Do not infer a subscription restriction from generic authorization errors.
 */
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
  if (metadata?.providerStatus === 403 && metadata.providerCode === "client_attestation_denied") return true;
  // pi-ai often flattens the response into "Provider API error (403): {…}".
  // Parse the response body rather than matching a code mentioned in prose.
  const raw = message?.trim() ?? "";
  const prefixed = raw.match(/^(?:[^\r\n{}]{1,120} API error \(403\)|(?:HTTP\s+)?403|Error code:\s*403)\s*[:\-]?\s*(\{[\s\S]*\})$/i);
  const body = prefixed?.[1] ?? (metadata?.providerStatus === 403 && raw.startsWith("{") ? raw : undefined);
  if (!body) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const value = parsed as { code?: unknown; error?: unknown };
    return value.code === "client_attestation_denied" || (
      value.error !== null && typeof value.error === "object" &&
      !Array.isArray(value.error) &&
      (value.error as { code?: unknown }).code === "client_attestation_denied"
    );
  } catch {
    return false;
  }
}
