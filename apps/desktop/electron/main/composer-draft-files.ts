import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, rm } from "node:fs/promises";
import { basename } from "node:path";
import { imageMimeFor, MAX_IMAGE_BYTES, MAX_TEXT_BYTES } from "@pi-desktop/host-runtime";
import type { ComposerPasteFile, ComposerPastedFile } from "@pi-desktop/shared";
import { classifyClipboardFiles, discardComposerFileReference, referenceComposerFiles } from "./composer-file-references.ts";
import { isImageFile, MAX_FILES, MAX_TOTAL_BYTES, mimeTypeForPath, prepareImports, preparePasteFiles, saveComposerPasteFiles } from "./composer-paste.ts";

type DraftFile = {
  file: ComposerPastedFile;
  source: { bytes: Uint8Array } | { path: string; project: string };
};

async function snapshot(source: string, size: number) {
  const handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== size) throw new Error("Selected file changed");
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (!bytesRead) throw new Error("Selected file changed");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

function copiedFile(name: string, mimeType: string, bytes: Uint8Array): DraftFile {
  return {
    file: { path: `pi-draft:${randomUUID()}`, name, mimeType, size: bytes.byteLength,
      kind: isImageFile(name, mimeType) ? "image" : "file" },
    source: { bytes },
  };
}

export class ComposerDraftFiles {
  private readonly files = new Map<string, DraftFile>();
  private readonly claiming = new Set<string>();

  private stage(batch: DraftFile[], retain: unknown) {
    if (!Array.isArray(retain) || retain.length > MAX_FILES || !retain.every(key => typeof key === "string")) {
      throw new Error("Invalid draft attachment selection");
    }
    const keep = new Set([...retain, ...this.claiming]);
    const retained = [...this.files.values()].filter(item => keep.has(item.file.path));
    const total = [...retained, ...batch].reduce((sum, item) => sum + ("bytes" in item.source ? item.file.size : 0), 0);
    if (retained.length + batch.length > MAX_FILES || total > MAX_TOTAL_BYTES) throw new Error("Draft attachment limit exceeded");
    for (const key of this.files.keys()) if (!keep.has(key)) this.files.delete(key);
    for (const item of batch) this.files.set(item.file.path, item);
    return batch.map(item => item.file);
  }

  paste(files: ComposerPasteFile[], retain: unknown) {
    return this.stage(preparePasteFiles(files).map(({ name, mimeType, bytes }) => copiedFile(name, mimeType, new Uint8Array(bytes))), retain);
  }

  async pick(paths: string[], retain: unknown, reference: boolean, projectPath: string | null) {
    const clipboard = reference ? await classifyClipboardFiles(paths) : undefined;
    const copies = await prepareImports(clipboard
      ? clipboard.sources.filter((_, index) => clipboard.importable[index]).map(item => item.path)
      : paths);
    const batch: DraftFile[] = [];
    let nextCopy = 0;
    for (const index of paths.keys()) {
      if (clipboard && !clipboard.importable[index]) {
        if (!projectPath) throw new Error("Local file references require a local project");
        const { path, size } = clipboard.sources[index];
        batch.push({
          file: { path: `pi-draft-ref:${randomUUID()}`, name: basename(path), size, kind: "file", mimeType: mimeTypeForPath(path) },
          source: { path, project: await realpath(projectPath) },
        });
      } else {
        const { name, mimeType, source, size } = copies[nextCopy++];
        batch.push(copiedFile(name, mimeType, await snapshot(source, size)));
      }
    }
    return this.stage(batch, retain);
  }

  preview(key: string, imageOnly: boolean) {
    const entry = this.files.get(key);
    if (!entry || !("bytes" in entry.source)) throw new Error("Draft attachment unavailable");
    const { name, mimeType, size } = entry.file;
    const image = imageMimeFor(name, mimeType);
    if (size > (image ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES)) return { kind: "tooLarge", size };
    const buffer = Buffer.from(entry.source.bytes);
    if (image) return { kind: "image", size, dataUrl: `data:${image};base64,${buffer.toString("base64")}` };
    if (imageOnly || buffer.includes(0)) return { kind: "binary", size };
    return { kind: "text", size, content: buffer.toString("utf8") };
  }

  async adopt(dataDir: string, sessionId: string, projectPath: string | undefined, keys: unknown) {
    if (!Array.isArray(keys) || !keys.length || keys.length > MAX_FILES || new Set(keys).size !== keys.length) {
      throw new Error("Invalid draft attachment selection");
    }
    const batch = keys.map(key => {
      const entry = typeof key === "string" ? this.files.get(key) : undefined;
      if (!entry || this.claiming.has(key)) throw new Error("Draft attachment unavailable");
      return entry;
    });
    for (const key of keys) this.claiming.add(key);
    try {
      for (const { source } of batch) {
        if ("path" in source && (!projectPath || await realpath(projectPath) !== source.project || await realpath(source.path) !== source.path)) {
          throw new Error("Local file reference does not belong to this project");
        }
      }
      const saved: ComposerPastedFile[] = [];
      try {
        for (const { source, file } of batch) {
          const [result] = "path" in source
            ? await referenceComposerFiles(dataDir, sessionId, source.project, [source.path])
            : await saveComposerPasteFiles(dataDir, sessionId, [{ name: file.name, mimeType: file.mimeType, data: source.bytes.slice().buffer }]);
          saved.push(result);
        }
      } catch (error) {
        await Promise.all(saved.map(item => item.localReference
          ? discardComposerFileReference(dataDir, item.localReference)
          : rm(item.path, { force: true })));
        throw error;
      }
      for (const key of keys) this.files.delete(key);
      return saved;
    } finally {
      for (const key of keys) this.claiming.delete(key);
    }
  }
}

const drafts = new WeakMap<Electron.WebContents, ComposerDraftFiles>();

export function composerDraftFiles(sender: Electron.WebContents) {
  let draft = drafts.get(sender);
  if (!draft) {
    draft = new ComposerDraftFiles();
    drafts.set(sender, draft);
    sender.once("did-navigate", () => drafts.delete(sender));
  }
  return draft;
}
