import type { LanAttachmentSummary } from "@pi-desktop/shared";

const SAFE_ATTACHMENT_REF = /(?:^|[/\\])(attachments\/[0-9a-f]{64})$/i;
const SAFE_SCRATCH_REF = /(?:^|[/\\])(scratch\/[A-Za-z0-9_-]{1,128}\/[^\0\\?#]+)$/;
const SAFE_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/i;

/**
 * Extract a logical, host-path-free `blob/read` reference (`attachments/<sha256>` or
 * `scratch/<sessionId>/<rel>`), stripping any native host directory prefix and rejecting traversal.
 */
export function extractSafeImageBlobRef(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().replace(/\\/g, "/");
  if (!normalized) return undefined;
  const attachment = SAFE_ATTACHMENT_REF.exec(normalized);
  if (attachment) return attachment[1]!.toLowerCase();
  const scratch = SAFE_SCRATCH_REF.exec(normalized);
  if (!scratch) return undefined;
  const ref = scratch[1]!;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(ref)) return undefined;
  return ref;
}

function safeImageMime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return SAFE_IMAGE_MIME.test(trimmed) ? trimmed : undefined;
}

/** Safe metadata only, including for Desktop-authored history and the queue. */
export function projectLanAttachments(value: unknown): LanAttachmentSummary[] {
  if (!Array.isArray(value)) return [];
  const items: LanAttachmentSummary[] = [];
  for (const item of value.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Partial<LanAttachmentSummary> & { path?: unknown };
    const { name, kind, size } = record;
    if ((kind !== "file" && kind !== "image") || typeof name !== "string") continue;
    const label = name.split(/[\\/]/).at(-1)?.replace(/\p{Cc}/gu, "").trim().slice(0, 255);
    if (!label) continue;
    const ref = kind === "image" ? extractSafeImageBlobRef(record.ref ?? record.path) : undefined;
    const mimeType = kind === "image" ? safeImageMime(record.mimeType) : undefined;
    items.push({
      kind,
      name: label,
      ...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
      ...(ref ? { ref } : {}),
      ...(mimeType ? { mimeType } : {}),
    });
  }
  return items;
}

function unwrapToolPayload(toolResult: unknown, content: unknown): Record<string, unknown> | null {
  const candidates: unknown[] = [];
  if (toolResult && typeof toolResult === "object" && !Array.isArray(toolResult)) {
    const envelope = toolResult as Record<string, unknown>;
    if (envelope.details !== undefined) candidates.push(envelope.details);
    candidates.push(envelope);
  } else if (typeof toolResult === "string" && toolResult.trim().startsWith("{")) {
    try {
      candidates.push(JSON.parse(toolResult));
    } catch {
      // Ignore malformed JSON.
    }
  }
  if (typeof content === "string" && content.trim().startsWith("{")) {
    try {
      candidates.push(JSON.parse(content));
    } catch {
      // Ignore malformed JSON.
    }
  }
  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const record = candidate as Record<string, unknown>;
      if (record.kind === "generated-images" && Array.isArray(record.results)) return record;
    }
  }
  return null;
}

/** Extract safe `blob/read` image refs from `GenerateImages` tool results, without leaking native paths. */
export function projectGeneratedImages(toolName: string | undefined, toolResult: unknown, content: unknown): LanAttachmentSummary[] {
  if (toolName && toolName !== "GenerateImages") return [];
  const payload = unwrapToolPayload(toolResult, content);
  if (!payload || !Array.isArray(payload.results)) return [];
  const items: LanAttachmentSummary[] = [];
  for (let i = 0; i < payload.results.length && items.length < 20; i += 1) {
    const raw = payload.results[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (entry.status !== "succeeded") continue;
    const ref = extractSafeImageBlobRef(entry.path);
    if (!ref) continue;
    const mimeType = safeImageMime(entry.mimeType);
    const index = typeof entry.index === "number" && Number.isSafeInteger(entry.index) && entry.index >= 0 ? entry.index : i;
    items.push({
      kind: "image",
      name: `#${index + 1}`,
      ref,
      ...(mimeType ? { mimeType } : {}),
    });
  }
  return items;
}
