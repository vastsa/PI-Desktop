import type { GeneratedImageResult } from "@pi-desktop/shared";
import { boundedBytes } from "./download.js";

type Diagnostic = Pick<GeneratedImageResult, "providerCode" | "errorMessage">;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// These fields enter both model context and the persisted transcript. Never
// forward arbitrary response bodies, headers, nested metadata or stack traces.
export async function imageProviderError(response: Response, headers?: HeadersInit): Promise<Diagnostic> {
  let body: Record<string, unknown> | undefined;
  try {
    const bytes = await boundedBytes(response, 16 * 1024);
    body = record(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    // A truncated, oversized or non-JSON error must not replace the HTTP failure.
    return {};
  }
  if (!body) return {};
  const error = record(body.error) ?? record(body.detail) ?? body;
  const raw = [error.message, error.detail, body.error, body.message, body.detail].find(
    (value): value is string => typeof value === "string" && !!value.trim(),
  );
  const code = error.code ?? error.type;
  const result: Diagnostic = {};
  const secrets: string[] = [];
  for (const [name, value] of new Headers(headers)) {
    if (name === "content-type" || name === "accept" || !value) continue;
    if (/authorization/i.test(name)) secrets.push(value.replace(/^(?:Bearer|Basic)\s+/i, ""));
    if (/cookie/i.test(name)) {
      for (const cookie of value.split(";")) {
        const token = cookie.slice(cookie.indexOf("=") + 1).trim();
        if (token) secrets.push(token);
      }
    }
    secrets.push(value);
  }
  if ((typeof code === "string" || typeof code === "number") && /^[\w.-]{1,80}$/.test(String(code)) &&
      !/^sk-/i.test(String(code)) && !secrets.some(secret => String(code).includes(secret))) {
    result.providerCode = String(code);
  }
  if (!raw) return result;
  let text = raw.trim();
  for (const secret of secrets.sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, "\u0000");
  text = text.replaceAll("\u0000", "[REDACTED]")
    .replace(/(?:https?:\/\/|data:)[^\s]+/gi, "[REDACTED]")
    .replace(/\b(?:bearer|basic)\s+[^\s,;]+|\bsk-[\w-]+/gi, "[REDACTED]")
    .replace(/\b(?:authorization|cookie|api[ _-]?key|password|secret|(?:access[ _-]?|refresh[ _-]?)?token)["']?\s*[:=]\s*[^\r\n]+/gi, "[REDACTED]")
    .replace(/[\w+/=-]{96,}/g, "[REDACTED]")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  if (text) result.errorMessage = text.length > 1024 ? `${text.slice(0, 1023)}…` : text;
  return result;
}
