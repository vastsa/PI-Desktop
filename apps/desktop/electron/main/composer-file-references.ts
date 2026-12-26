import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { ErrorCodes, type ComposerPastedFile } from "@pi-desktop/shared";
import { importComposerFiles, mimeTypeForPath, selectImportableComposerImages } from "./composer-paste.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type FileReference = { version: 1; path: string; projectPath: string; sessionId: string };

async function referenceRoot(dataDir: string): Promise<string> {
  const data = await realpath(dataDir);
  const root = join(data, "composer-file-references");
  await mkdir(root, { recursive: true });
  if (await realpath(root) !== root) throw new Error("file reference directory was redirected");
  return root;
}

/** Called only with paths consumed from a sender-bound native selection. */
export async function referenceComposerFiles(
  dataDir: string,
  sessionId: string,
  projectPath: string,
  paths: string[],
): Promise<Array<ComposerPastedFile & { localReference: string }>> {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("invalid session id");
  if (paths.length > 20) throw new Error("too many referenced files (maximum 20)");
  const project = await realpath(projectPath);
  const prepared = await Promise.all(paths.map(async path => {
    if (!isAbsolute(path)) throw new Error("file reference path must be absolute");
    const canonical = await realpath(path);
    const info = await stat(canonical);
    if (!info.isFile()) throw new Error("selected path is not a file");
    return { path: canonical, size: info.size };
  }));
  const root = await referenceRoot(dataDir);
  return Promise.all(prepared.map(async ({ path, size }) => {
    const localReference = randomUUID();
    const record: FileReference = { version: 1, path, projectPath: project, sessionId };
    await writeFile(join(root, `${localReference}.json`), JSON.stringify(record), { flag: "wx", mode: 0o600 });
    return { path, name: basename(path), kind: "file" as const, mimeType: mimeTypeForPath(path), size, localReference };
  }));
}

/** Discard a record that Main created but never returned to the composer. */
export async function discardComposerFileReference(dataDir: string, localReference: string): Promise<void> {
  if (!UUID.test(localReference)) throw new Error("invalid file reference id");
  const root = await referenceRoot(dataDir);
  const recordPath = join(root, `${localReference}.json`);
  const canonical = await realpath(recordPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (canonical === null) return;
  if (canonical !== recordPath) throw new Error("file reference record was redirected");
  await rm(recordPath, { force: true });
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
  paths: string[],
): Promise<ComposerPastedFile[]> {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("invalid session id");
  const { sources, importable } = await classifyClipboardFiles(paths);
  const referencePaths = sources.filter((_, index) => !importable[index]).map(source => source.path);
  const imagePaths = sources.filter((_, index) => importable[index]).map(source => source.path);
  if (referencePaths.length > 0 && !projectPath) throw new Error("local file references require a local project");
  const referenced = referencePaths.length > 0 && projectPath
    ? await referenceComposerFiles(dataDir, sessionId, projectPath, referencePaths)
    : [];
  const imported = await importComposerFiles(dataDir, sessionId, imagePaths);
  let nextImage = 0;
  let nextReference = 0;
  return importable.map(isImage => {
    const file = isImage ? imported[nextImage++] : referenced[nextReference++];
    if (!file) throw new Error("pasted file result is missing");
    return file;
  });
}

export async function classifyClipboardFiles(paths: string[]) {
  if (paths.length > 20) throw new Error("too many referenced files (maximum 20)");
  const sources = await Promise.all(paths.map(async path => {
    if (!isAbsolute(path)) throw new Error("file reference path must be absolute");
    const canonical = await realpath(path);
    const info = await stat(canonical);
    if (!info.isFile()) throw new Error("selected path is not a file");
    return { path: canonical, size: info.size };
  }));
  return { sources, importable: selectImportableComposerImages(sources) };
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
