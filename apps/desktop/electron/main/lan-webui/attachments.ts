import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  isSvgAttachment, probeImageDimensions,
  type AgentPromptAttachment, type LanAttachmentSummary,
} from "@pi-desktop/shared";
import { mimeTypeForPath } from "../composer-paste";
import { LanError, type LanUpload } from "./ports";

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PASSIVE_EXTENSIONS = new Set([".txt", ".md", ".csv", ".tsv", ".json", ".log", ".pdf"]);

function extensionFor(file: LanUpload) {
  // Browser-supplied MIME cannot turn arbitrary bytes (including SVG) into
  // provider image input. Unsupported formats stay ordinary file references.
  if (!isSvgAttachment(undefined, file.name) && probeImageDimensions(file.data)) {
    const first = file.data[0];
    return { extension: first === 0x89 ? ".png" : first === 0xff ? ".jpg" : first === 0x47 ? ".gif" : ".webp", kind: "image" as const };
  }
  const original = extname(file.name).toLowerCase();
  return { extension: PASSIVE_EXTENSIONS.has(original) ? original : ".bin", kind: "file" as const };
}

async function safeDirectory(parent: string, name: string) {
  const path = join(parent, name);
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  // lstat rejects a pre-existing symlink or junction even if it targets a
  // directory. The configured data root itself was resolved by Main.
  if (!(await lstat(path)).isDirectory()) throw new LanError(409, "UPLOAD_LOCATION_UNAVAILABLE");
  return path;
}

export type LanAttachmentBatch = { attachments: AgentPromptAttachment[]; discard(): Promise<void> };

/** Snapshot the explicitly sent bytes under a generated, session-owned path. */
export async function saveLanAttachmentBatch(
  dataDir: string, sessionId: string, files: readonly LanUpload[], warn: (message: string) => void,
): Promise<LanAttachmentBatch> {
  if (!SAFE_SESSION_ID.test(sessionId)) throw new LanError(400, "INVALID_ARGUMENT");
  const scratch = await safeDirectory(await realpath(dataDir), "scratch");
  const session = await safeDirectory(scratch, sessionId);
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
      const { extension, kind } = extensionFor(file);
      const original = basename(file.name, extname(file.name));
      const label = [...original].slice(0, 48).join("").replace(/[^\p{L}\p{N}_-]+/gu, "_") || "file";
      const path = join(batch, `${index + 1}-${label}${extension}`);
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
