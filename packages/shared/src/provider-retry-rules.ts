export interface ProviderRetryRule {
  providerId: string;
  statusCode?: number;
  keyword?: string;
}

export const MAX_PROVIDER_RETRY_RULES = 32;
export const MAX_PROVIDER_RETRY_KEYWORD_LENGTH = 200;

function validText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= limit;
}

function validRule(value: unknown): value is ProviderRetryRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => !["providerId", "statusCode", "keyword"].includes(key))) return false;
  if (!("providerId" in value) || !validText(value.providerId, 256)) return false;
  if ("statusCode" in value) {
    const code = value.statusCode;
    if (typeof code !== "number" || !Number.isInteger(code) || code < 400 || code > 599) return false;
  }
  if ("keyword" in value && !validText(value.keyword, MAX_PROVIDER_RETRY_KEYWORD_LENGTH)) return false;
  return "statusCode" in value || "keyword" in value;
}

export function isValidProviderRetryRules(value: unknown): value is ProviderRetryRule[] {
  if (!Array.isArray(value) || value.length > MAX_PROVIDER_RETRY_RULES) return false;
  for (const rule of value) if (!validRule(rule)) return false;
  return true;
}

/** Never broaden an invalid rule by silently dropping a malformed condition. */
export function normalizeProviderRetryRules(value: unknown): ProviderRetryRule[] {
  if (!isValidProviderRetryRules(value)) return [];
  return value.map(({ providerId, statusCode, keyword }) => ({
    providerId: providerId.trim(),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(keyword !== undefined ? { keyword: keyword.trim() } : {}),
  }));
}

/** Only supplements normal provider classification; cancellation always takes precedence. */
export function matchesProviderRetryRule(
  rules: readonly ProviderRetryRule[] | undefined,
  providerId: string,
  statusCode: number | undefined,
  message: string,
): boolean {
  if (!rules?.length) return false;
  const text = message.toLowerCase();
  return normalizeProviderRetryRules(rules).some((rule) =>
    rule.providerId === providerId &&
    (rule.statusCode === undefined || rule.statusCode === statusCode) &&
    (rule.keyword === undefined || text.includes(rule.keyword.toLowerCase())),
  );
}
