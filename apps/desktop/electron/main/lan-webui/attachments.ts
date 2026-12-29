import type { LanAttachmentSummary } from "@pi-desktop/shared";

/** Safe metadata only, including for Desktop-authored history and the queue. */
export function projectLanAttachments(value: unknown): LanAttachmentSummary[] {
  if (!Array.isArray(value)) return [];
  const items: LanAttachmentSummary[] = [];
  for (const item of value.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const { name, kind, size } = item as Partial<LanAttachmentSummary>;
    if ((kind !== "file" && kind !== "image") || typeof name !== "string") continue;
    const label = name.split(/[\\/]/).at(-1)?.replace(/\p{Cc}/gu, "").trim().slice(0, 255);
    if (!label) continue;
    items.push({ kind, name: label, ...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? { size } : {}) });
  }
  return items;
}
