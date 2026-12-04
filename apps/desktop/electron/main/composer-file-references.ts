import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { ErrorCodes, type ComposerPastedFile } from "@pi-desktop/shared";
import type { SelectedClipboardFile } from "./composer-picker.ts";
import { constants } from "node:fs";
import { saveComposerPasteFiles, mimeTypeForPath, selectImportableComposerImages } from "./composer-paste.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type FileReference = { version: 1; path: string; projectPath: string; sessionId: string };

async function referenceRoot(dataDir: string): Promise<string> {
  const data = await realpath(dataDir);
  const root = join(data, "composer-file-references");
  await mkdir(root, { recursive: true });
  if (await realpath(root) !== root) throw new Error("file reference directory was redirected");
  return root;
}

/**
 * Native clipboard disk files: image files are copied into session scratch
 * like picker imports so vision models receive their bytes even after the
 * source (often a screenshot tool's temp file) disappears. Everything else,
 * and images beyond the import bounds, stays a metadata-only live reference.
 * Results keep the paste order because the renderer pairs them by index.
 * Called only with paths consumed from a sender-bound native selection.
 */
export async function pasteComposerClipboardFiles(
  dataDir: string,
  sessionId: string,
  projectPath: string | undefined,
  paths: (string | SelectedClipboardFile)[],
): Promise<ComposerPastedFile[]> {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("invalid session id");
  if (paths.length > 20) throw new Error("too many referenced files (maximum 20)");
  const sources = await Promise.all(paths.map(async selection => {
    const path = typeof selection === "string" ? selection : selection.path;
    if (!isAbsolute(path)) throw new Error("file reference path must be absolute");
    const canonical = await realpath(path);
    if (canonical !== path) throw new Error("referenced file was redirected");
    const info = await stat(canonical);
    if (typeof selection !== "string" && (selection.ino !== info.ino || selection.dev !== info.dev)) throw new Error("referenced file was redirected");
    if (!info.isFile()) throw new Error("selected path is not a file");
    return { path, size: info.size, dev: info.dev, ino: info.ino };
  }));
  const importable = selectImportableComposerImages(sources);
  const needsReferences = importable.includes(false);
  if (needsReferences && !projectPath) throw new Error("local file references require a local project");
  const project = needsReferences && projectPath ? await realpath(projectPath) : undefined;
  const root = project ? await referenceRoot(dataDir) : undefined;
  const created: string[] = [];
  const files: ComposerPastedFile[] = [];
  try {
    for (const [index, { path, size, dev, ino }] of sources.entries()) {
      const name = basename(path), mimeType = mimeTypeForPath(path);
      if (importable[index]) {
        // Check the opened file, then read only the admitted byte count from that handle.
        const input = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          const current = await input.stat();
          if (!current.isFile() || current.ino !== ino || current.dev !== dev || current.size !== size || await realpath(path) !== path) {
            throw new Error("referenced file was redirected or changed");
          }
          const bytes = new Uint8Array(size);
          for (let offset = 0; offset < size;) {
            const { bytesRead } = await input.read(bytes, offset, size - offset, offset);
            if (!bytesRead) throw new Error("import file could not be read");
            offset += bytesRead;
          }
          const [image] = await saveComposerPasteFiles(dataDir, sessionId, [{ name, mimeType, data: bytes.buffer }]);
          if (!image) throw new Error("pasted image result is missing");
          created.push(image.path);
          files.push(image);
        } finally { await input.close(); }
      } else {
        if (!root || !project) throw new Error("local file references require a local project");
        const localReference = randomUUID();
        const record: FileReference = { version: 1, path, projectPath: project, sessionId };
        const destination = join(root, `${localReference}.json`);
        const output = await open(destination, "wx", 0o600);
        created.push(destination);
        try { await output.writeFile(JSON.stringify(record)); } finally { await output.close(); }
        files.push({ path, name, kind: "file", mimeType, size, localReference });
      }
    }
    return files;
  } catch (error) {
    await Promise.all(created.map(path => rm(path, { force: true })));
    throw error;
  }
}

/** Refresh metadata only; reading contents still belongs to normal tool admission. */
export async function resolveComposerFileReference(
  dataDir: string,
  projectPath: string | undefined,
  path: string,
  localReference: string,
): Promise<ComposerPastedFile> {
  if (!UUID.test(localReference) || !projectPath) {
    throw Object.assign(new Error("local file reference is unavailable in this project"), { errorCode: ErrorCodes.PATH_OUTSIDE_WORKSPACE });
  }
  const root = await referenceRoot(dataDir);
  const recordPath = join(root, `${localReference}.json`);
  if (await realpath(recordPath) !== recordPath) throw new Error("file reference record was redirected");
  const record: FileReference = JSON.parse(await readFile(recordPath, "utf8"));
  if (record.version !== 1 || record.path !== path || record.projectPath !== await realpath(projectPath)) {
    throw Object.assign(new Error("local file reference does not belong to this project"), { errorCode: ErrorCodes.PATH_OUTSIDE_WORKSPACE });
  }
  try {
    if (await realpath(path) !== path) throw new Error("referenced file was redirected");
    const info = await stat(path);
    if (!info.isFile()) throw new Error("referenced path is not a file");
    return { path, name: basename(path), kind: "file", mimeType: mimeTypeForPath(path), size: info.size, localReference };
  } catch (cause) {
    throw Object.assign(new Error(`Referenced file is unavailable: ${path}`, { cause }), { errorCode: ErrorCodes.NOT_FOUND });
  }
}
