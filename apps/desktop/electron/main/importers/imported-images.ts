import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { MAX_INLINE_IMAGE_BYTES, probeImageDimensions } from "@pi-desktop/shared";
import { ensureAttachmentBlob } from "../prompt-attachments";
import type { ImportedSession, ImportedSourceImage } from "./types";

export type ImportedAttachmentWarnings = {
  missing: number;
  unsupported: number;
  unreadable: number;
};

const imageMime = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
} as const;

function inside(root: string, target: string): boolean {
  const part = relative(root, target);
  return Boolean(part) && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

function readInlineImage(dataUrl: string) {
  const comma = dataUrl.indexOf(",");
  if (comma < 0 || dataUrl.length - comma > Math.ceil(MAX_INLINE_IMAGE_BYTES * 4 / 3) + 5) return null;
  const type = /^data:(image\/(?:png|jpeg|gif|webp));base64$/i.exec(dataUrl.slice(0, comma))?.[1];
  if (!type) return null;
  const mimeType = type.toLowerCase();
  const bytes = Buffer.from(dataUrl.slice(comma + 1), "base64");
  return { bytes, mimeType, name: `image.${mimeType.split("/")[1]}` };
}

type ImageData = NonNullable<ReturnType<typeof readInlineImage>>;

function supportedImage(image: ImageData | null): image is ImageData {
  return Boolean(image?.bytes.length && image.bytes.length <= MAX_INLINE_IMAGE_BYTES && probeImageDimensions(image.bytes));
}

function sourceIsMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function readLocalImage(sourcePath: string, projectPath: string | null, codexRoot?: string) {
  if (!sourcePath || !isAbsolute(sourcePath) || sourcePath.startsWith("\\\\")) return null;
  const path = await realpath(sourcePath);
  const knownClipboard = /^codex-clipboard-[\da-f-]{36}\.(png|jpe?g|gif|webp)$/i.test(basename(path));
  const workspace = projectPath && await realpath(projectPath).catch(() => null);
  const generated = codexRoot && await realpath(codexRoot).then((root) => join(root, "generated_images"), () => null);
  const trusted = (workspace && inside(workspace, path)) ||
    (generated && inside(generated, path)) ||
    (knownClipboard && inside(await realpath(tmpdir()), path));
  if (!trusted) return null;
  const mimeType = imageMime[extname(path).toLowerCase() as keyof typeof imageMime];
  if (!mimeType) return null;
  const info = await stat(path);
  if (!info.isFile() || info.size === 0 || info.size > MAX_INLINE_IMAGE_BYTES) return null;
  return { bytes: await readFile(path), mimeType, name: basename(path) };
}

async function readImage(source: ImportedSourceImage, projectPath: string | null, codexRoot?: string) {
  if ("dataUrl" in source) return readInlineImage(source.dataUrl);
  try {
    return await readLocalImage(source.path, projectPath, codexRoot);
  } catch (error) {
    if (source.fallbackDataUrl && sourceIsMissing(error)) {
      const cached = readInlineImage(source.fallbackDataUrl);
      if (supportedImage(cached)) return { ...cached, name: basename(source.path) };
    }
    throw error;
  }
}

export async function materializeImportedImages(
  dataDir: string,
  session: ImportedSession,
  codexRoot?: string,
): Promise<ImportedAttachmentWarnings> {
  const warnings: ImportedAttachmentWarnings = { missing: 0, unsupported: 0, unreadable: 0 };
  for (const message of session.messages) {
    const images = message.sourceImages;
    delete message.sourceImages;
    if (!images?.length) continue;
    const attachments = [...(message.attachments ?? [])];
    const stored = new Set(attachments.map(({ ref }) => ref));
    for (const source of images) {
      let image: ImageData | null;
      try {
        image = await readImage(source, session.session.projectPath, codexRoot);
      } catch (error) {
        if (sourceIsMissing(error)) warnings.missing++;
        else warnings.unreadable++;
        continue;
      }
      if (!supportedImage(image)) {
        warnings.unsupported++;
        continue;
      }
      try {
        const ref = ensureAttachmentBlob(dataDir, image.bytes);
        if (stored.has(ref)) continue;
        stored.add(ref);
        attachments.push({
          kind: "image", name: image.name, ref,
          mimeType: image.mimeType, size: image.bytes.length,
        });
      } catch {
        warnings.unreadable++;
      }
    }
    if (attachments.length) message.attachments = attachments;
  }
  return warnings;
}
