import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyUpload, sessionScratchDirectory, storedAttachmentName } from "@pi-desktop/host-runtime";
import type { AgentPromptAttachment, LanAttachmentSummary } from "@pi-desktop/shared";
import { mimeTypeForPath } from "../composer-paste";
import { LanError, type LanUpload } from "./ports";

export type LanAttachmentBatch = { attachments: AgentPromptAttachment[]; discard(): Promise<void> };

/** Snapshot the explicitly sent bytes under a generated, session-owned path. */
export async function saveLanAttachmentBatch(
  dataDir: string, sessionId: string, files: readonly LanUpload[], warn: (message: string) => void,
): Promise<LanAttachmentBatch> {
  const session = await sessionScratchDirectory(dataDir, sessionId).catch((error: { code?: string }) => {
    if (error.code === "INVALID_ARGUMENT") throw new LanError(400, "INVALID_ARGUMENT");
    if (error.code === "CONFLICT") throw new LanError(409, "UPLOAD_LOCATION_UNAVAILABLE");
    throw error;
  });
  const batch = await mkdtemp(join(session, "lan-"));
  const attachments: AgentPromptAttachment[] = [];
  const discard = async () => {
    try {
      await rm(batch, { recursive: true, force: true });
    } catch {
      warn("lan webui could not discard an unadmitted upload");
    }
  };
  try {
    for (const [index, file] of files.entries()) {
      const { extension, kind } = classifyUpload(file.name, file.data);
      const path = join(batch, `${index + 1}-${storedAttachmentName(file.name, extension)}`);
      await writeFile(path, file.data, { flag: "wx", mode: 0o600 });
      attachments.push({ path, name: file.name, size: file.data.byteLength, kind, mimeType: mimeTypeForPath(path) });
    }
    return { attachments, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}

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
