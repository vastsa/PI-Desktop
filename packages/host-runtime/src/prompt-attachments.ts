/**
 * Prompt attachment preparation, shared by Electron main and the headless Host.
 *
 * Resolves renderer-supplied attachment paths against the session roots
 * (project, session scratch, content-addressed attachments), stores image
 * bytes as content-addressed blobs, and decides whether an image is inlined
 * for a vision-capable model or handed to the agent as a file reference.
 */
import { createHash } from "node:crypto";
import {
  constants as fsConstants,
  createReadStream,
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { copyFile, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  ErrorCodes,
  appendLocalFileReferenceContext,
  fileLineLabel,
  MAX_FILE_LINE_REFERENCES,
  parseFileLineRange,
  formatFileInsert,
  formatPromptPathText,
  imageExceedsInlineDimensions,
  isSvgAttachment,
  locateInlinePromptPaths,
  probeImageDimensions,
  SVG_MIME_TYPE,
  MAX_INLINE_IMAGE_BYTES,
  type AgentPromptAttachment,
  type ComposerPastedFile,
  type MessageAttachment,
} from "@pi-desktop/shared";

export { MAX_INLINE_IMAGE_BYTES } from "@pi-desktop/shared";

const IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "heic",
  "jpeg",
  "jpg",
  "png",
  "tif",
  "tiff",
  "webp",
]);
const IMAGE_MIME_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/heic",
  "image/jpeg",
  "image/png",
  "image/tiff",
  "image/webp",
]);
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  heic: "image/heic",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
};
type PromptPath = {
  absolute: string;
  root: "project" | "scratch" | "attachment";
};

export type LocalAttachmentResolver = {
  isProjectFile(path: string, projectPath: string | null): boolean;
  resolveReference(
    dataRoot: string, projectPath: string | undefined, path: string, localReference: string,
  ): Promise<ComposerPastedFile>;
};

export type PreparedPromptAttachment = {
  message: MessageAttachment;
  fallbackPath: string;
  inlineData?: string;
};

function pathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

function canonicalPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function promptMimeType(path: string, supplied?: string, name?: string): string {
  if (isSvgAttachment(supplied, path, name)) return SVG_MIME_TYPE;
  const value = supplied?.trim().toLowerCase();
  if (value) return value;
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return IMAGE_MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
}

function isImagePromptAttachment(
  attachment: AgentPromptAttachment,
  path: string,
): boolean {
  const mimeType = promptMimeType(path, attachment.mimeType, attachment.name);
  if (mimeType === SVG_MIME_TYPE) return false;
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return (
    attachment.kind === "image" ||
    mimeType.startsWith("image/") ||
    IMAGE_MIME_TYPES.has(mimeType) ||
    IMAGE_EXTENSIONS.has(extension)
  );
}

function resolvePromptPath(
  dataRoot: string,
  sessionId: string,
  projectPath: string | undefined,
  rawPath: string,
): PromptPath | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  const scratchRoot = join(dataRoot, "scratch", sessionId);
  const attachmentRoot = join(dataRoot, "attachments");
  const roots: Array<{ path: string; root: PromptPath["root"] }> = [
    { path: scratchRoot, root: "scratch" },
    { path: attachmentRoot, root: "attachment" },
    ...(projectPath ? [{ path: projectPath, root: "project" as const }] : []),
  ];
  const candidate = isAbsolute(trimmed)
    ? resolve(trimmed)
    : trimmed.startsWith("attachments/")
      ? resolve(dataRoot, trimmed)
      : projectPath
        ? resolve(projectPath, trimmed)
        : undefined;
  if (!candidate) return undefined;
  const realCandidate = canonicalPath(candidate);
  if (!realCandidate) return undefined;
  for (const entry of roots) {
    const realRoot = canonicalPath(entry.path);
    if (realRoot && pathInside(realRoot, realCandidate)) {
      try {
        if (!statSync(realCandidate).isFile()) return undefined;
      } catch {
        return undefined;
      }
      return { absolute: realCandidate, root: entry.root };
    }
  }
  return undefined;
}

function displayPromptPath(
  promptPath: PromptPath,
  projectPath: string | undefined,
): string {
  if (promptPath.root !== "project" || !projectPath) return promptPath.absolute;
  const relativePath = relative(projectPath, promptPath.absolute);
  return relativePath && !relativePath.startsWith("..")
    ? relativePath
    : promptPath.absolute;
}

function ensureAttachmentBlob(dataRoot: string, bytes: Buffer): string {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const root = join(dataRoot, "attachments");
  mkdirSync(root, { recursive: true });
  const target = join(root, hash);
  if (!existsSync(target)) {
    try {
      writeFileSync(target, bytes, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  return `attachments/${hash}`;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(path);
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function ensureAttachmentBlobFromFile(
  dataRoot: string,
  source: string,
): Promise<string> {
  const hash = await hashFile(source);
  const root = join(dataRoot, "attachments");
  mkdirSync(root, { recursive: true });
  const target = join(root, hash);
  if (!existsSync(target)) {
    try {
      await copyFile(source, target, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  return `attachments/${hash}`;
}

async function fallbackPathForStoredAttachment(
  dataRoot: string,
  sessionId: string,
  source: PromptPath,
  name: string,
): Promise<string> {
  if (source.root !== "attachment") return source.absolute;
  const root = join(dataRoot, "scratch", sessionId, "replayed");
  mkdirSync(root, { recursive: true });
  const safeName = name.replace(/[^\p{L}\p{N}._-]+/gu, "_") || "attachment";
  const target = join(root, `${safeName}-${createHash("sha256").update(source.absolute).digest("hex").slice(0, 12)}`);
  if (!existsSync(target)) {
    try {
      await copyFile(source.absolute, target, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  return target;
}

export async function preparePromptAttachments(
  dataRoot: string,
  sessionId: string,
  projectPath: string | undefined,
  attachments: readonly AgentPromptAttachment[],
  supportsVision: boolean,
  /**
   * The prompt text this input carries, with the attachment chips the Composer
   * left inline. An image named there keeps that text on the durable message and
   * in the prompt, instead of being appended after the body.
   */
  promptContent: string,
  /** References only the Desktop composer can create; refused without it. */
  local?: LocalAttachmentResolver,
): Promise<PreparedPromptAttachment[]> {
  const prepared: PreparedPromptAttachment[] = [];
  if (attachments.filter(attachment => attachment.lineRange !== undefined).length > MAX_FILE_LINE_REFERENCES) {
    throw Object.assign(new Error("Too many file line references"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  // Reference order is the user's order, so each entry takes the next matching
  // `@path` text the prompt holds.
  const inlineSpans = locateInlinePromptPaths(
    promptContent,
    attachments.map((attachment) => attachment.path),
  );
  for (const [index, attachment] of attachments.entries()) {
    if (attachment.lineRange !== undefined) {
      if (attachment.localReference !== undefined) {
        throw Object.assign(new Error("File references cannot combine a line range and local reference"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const lineRange = parseFileLineRange(attachment.lineRange);
      if (!lineRange || attachment.kind !== "file" || !local?.isProjectFile(attachment.path, projectPath ?? null)) {
        throw Object.assign(new Error("Invalid file line reference for the session project"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const name = attachment.name || attachment.path.split(/[\\/]/).at(-1) || "file";
      const inlinePath = fileLineLabel(attachment.path, lineRange);
      prepared.push({
        message: { kind: "file", name, ref: attachment.path, lineRange, inlinePath },
        fallbackPath: attachment.path,
      });
      continue;
    }
    if (attachment.localReference !== undefined) {
      if (!local) {
        throw Object.assign(new Error("Local file references are not available on this Host"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
      }
      const file = await local.resolveReference(dataRoot, projectPath, attachment.path, attachment.localReference);
      prepared.push({
        message: {
          kind: "file", name: file.name, ref: file.path, mimeType: file.mimeType,
          size: file.size, localReference: file.localReference,
          ...(inlineSpans[index] ? { inlinePath: formatPromptPathText(file.path) } : {}),
        },
        fallbackPath: file.path,
      });
      continue;
    }
    const source = resolvePromptPath(dataRoot, sessionId, projectPath, attachment.path);
    if (!source) {
      throw Object.assign(new Error(`Attachment path is outside the session roots: ${attachment.path}`), {
        errorCode: ErrorCodes.PATH_OUTSIDE_WORKSPACE,
      });
    }
    const name = attachment.name.trim() || source.absolute.split(/[\\/]/).at(-1) || "attachment";
    const mimeType = promptMimeType(source.absolute, attachment.mimeType, name);
    const isImage = isImagePromptAttachment(attachment, source.absolute);
    if (!isImage) {
      prepared.push({
        message: {
          kind: "file",
          name,
          ref: attachment.path,
          ...(mimeType !== "application/octet-stream" ? { mimeType } : {}),
          ...(Number.isFinite(attachment.size) ? { size: attachment.size } : {}),
        },
        fallbackPath: mimeType === SVG_MIME_TYPE && source.root === "attachment"
          ? await fallbackPathForStoredAttachment(dataRoot, sessionId, source, name)
          : displayPromptPath(source, projectPath),
      });
      continue;
    }

    const size = statSync(source.absolute).size;
    const read = supportsVision && size <= MAX_INLINE_IMAGE_BYTES
      ? await readFile(source.absolute)
      : undefined;
    // A provider rejects an image past its pixel limit even when the bytes are
    // small; it takes the `@path` fallback instead of poisoning history (#1913).
    const bytes = read && !imageExceedsInlineDimensions(probeImageDimensions(read))
      ? read
      : undefined;
    const inline = bytes !== undefined;
    const ref =
      source.root === "attachment" && attachment.path.trim().startsWith("attachments/")
        ? attachment.path.trim()
        : read
          ? ensureAttachmentBlob(dataRoot, read)
          : await ensureAttachmentBlobFromFile(dataRoot, source.absolute);
    // The user's own position for this image: the draft named its path between
    // words, so the text stays in the prompt and the transcript renders the
    // image there.
    const inlinePath = inlineSpans[index]
      ? formatPromptPathText(attachment.path)
      : undefined;
    const fallbackPath = inline
      ? displayPromptPath(source, projectPath)
      : await fallbackPathForStoredAttachment(
          dataRoot,
          sessionId,
          source,
          name,
        );
    prepared.push({
      message: {
        kind: "image",
        name,
        ref,
        mimeType,
        size,
        ...(inlinePath ? { inlinePath } : {}),
      },
      fallbackPath,
      ...(bytes
        ? { inlineData: bytes.toString("base64") }
        : {}),
    });
  }
  return prepared;
}

export function appendPromptFallbackPaths(
  content: string,
  attachments: readonly PreparedPromptAttachment[],
): string {
  const paths = attachments
    .filter((attachment) => !attachment.inlineData && !attachment.message.localReference && !attachment.message.lineRange)
    // A path the prompt already names at the user's own position needs no second
    // copy at the end; a rewritten fallback (a replayed copy) still travels.
    .filter(
      (attachment) =>
        attachment.message.inlinePath !== formatPromptPathText(attachment.fallbackPath),
    )
    .map((attachment) => formatFileInsert(attachment.fallbackPath, "file"))
    .join("")
    .trim();
  const text = content.trim();
  return appendLocalFileReferenceContext([text, paths].filter(Boolean).join("\n"),
    attachments.map(attachment => ({ ...attachment.message, path: attachment.fallbackPath })));
}

/** The attachment list `agent.prompt` takes: inline image bytes and line references. */
export function sidecarPromptAttachments(attachments: readonly PreparedPromptAttachment[]) {
  return attachments.filter(({ inlineData, message }) => inlineData || message.lineRange).map(({ message, inlineData }) => ({
    path: message.ref,
    name: message.name,
    kind: message.kind,
    mimeType: message.mimeType,
    size: message.size,
    data: inlineData,
    ...(message.lineRange ? { lineRange: message.lineRange } : {}),
    ...(message.inlinePath ? { inlinePath: message.inlinePath } : {}),
  }));
}
