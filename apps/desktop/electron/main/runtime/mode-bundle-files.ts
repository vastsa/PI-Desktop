/** Checked file and path primitives shared by mode storage and its journal. */
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { normalizeModeBundlePath } from "@pi-desktop/shared";

export type ModeBundleError = Error & { errorCode: string; data?: Record<string, unknown> };

export function bundleError(errorCode: string, message: string, data?: Record<string, unknown>): ModeBundleError {
  return Object.assign(new Error(message), {
    errorCode,
    ...(data ? { data: { errorCode, ...data } } : {}),
  });
}

export function invalid(message: string): ModeBundleError {
  return bundleError("MODE_DEFINITION_INVALID", message, { errors: [message] });
}

export function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function errorMessage(error: unknown): string {
  if (code(error) === "ELOOP") return "is a symbolic link; copy the file into the mode instead";
  if (code(error) === "EACCES" || code(error) === "EPERM") return "is not readable";
  return error instanceof Error ? error.message : String(error);
}

export async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (code(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** Check ancestors top down: lstat of the leaf alone would follow a junction above it. */
export async function inspectModeDirectory(path: string): Promise<Stats | undefined> {
  const absolute = resolve(path);
  const { root } = parse(absolute);
  let current = root;
  let info = await statIfPresent(root);
  for (const segment of absolute.slice(root.length).split(sep).filter(Boolean)) {
    if (!info) return undefined;
    current = join(current, segment);
    info = await statIfPresent(current);
    if (info?.isSymbolicLink()) throw invalid(`${basename(current)}: is a symbolic link or junction`);
    if (info && !info.isDirectory()) throw invalid(`${basename(current)}: is not a directory`);
  }
  return info;
}

export function isInsideDirectory(root: string, candidate: string): boolean {
  const from = resolve(root);
  const to = resolve(candidate);
  return from === to || to.startsWith(from.endsWith(sep) ? from : `${from}${sep}`);
}

export function resolveBundleReference(
  modeDir: string,
  reference: string,
): { ok: true; path: string } | { ok: false; error: string } {
  const normalized = normalizeModeBundlePath(reference);
  if (!normalized.ok) return normalized;
  const segments = normalized.path.split("/");
  if (segments.some((part) => /[:<>"|?*\u0000-\u001f]|[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part))) {
    return { ok: false, error: "must use portable file names, without device names, streams or trailing dots/spaces" };
  }
  const target = resolve(modeDir, ...segments);
  if (!isInsideDirectory(modeDir, target)) return { ok: false, error: "must stay inside the mode directory" };
  return { ok: true, path: target };
}

export function referencePath(modeDir: string, reference: string): string {
  if (reference !== reference.trim()) throw invalid(`${reference}: uses a noncanonical file name`);
  const resolved = resolveBundleReference(modeDir, reference);
  if (!resolved.ok) throw invalid(`${reference}: ${resolved.error}`);
  return resolved.path;
}

function fileProblem(info: Stats, maxLinks: number): string | undefined {
  if (info.isSymbolicLink()) return "is a symbolic link; copy the file into the mode instead";
  if (!info.isFile()) return "is not a regular file";
  if (info.nlink < 1 || info.nlink > maxLinks) return "is hardlinked; copy the file into the mode instead";
  return undefined;
}

export async function inspectModeFile(path: string, maxLinks = 1): Promise<Stats | undefined> {
  const parent = dirname(path);
  if (!(await inspectModeDirectory(parent))) return undefined;
  const info = await statIfPresent(path);
  if (!info) return undefined;
  const problem = fileProblem(info, maxLinks);
  if (problem) throw invalid(problem);
  // A trusted ancestor can use a Windows short name (for example TEMP), but
  // a reference's leaf must actually have the name it claims.
  if (process.platform === "win32" && basename(await realpath(path)).toLowerCase() !== basename(path).toLowerCase()) {
    throw invalid("uses an aliased file name");
  }
  return info;
}

type Identity = Pick<Stats, "dev" | "ino">;
export function sameEntry(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export function sameVersion(a: Stats, b: Stats): boolean {
  return sameEntry(a, b) && a.nlink === b.nlink && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Bounded, byte-preserving read; verify the opened file before reading any data. */
export async function readModeBytes(path: string, maxBytes: number, maxLinks = 1): Promise<{ bytes: Buffer; info: Stats } | undefined> {
  const expected = await inspectModeFile(path, maxLinks);
  if (!expected) return undefined;
  if (expected.size > maxBytes) throw invalid(`larger than ${maxBytes} bytes`);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    const problem = fileProblem(info, maxLinks);
    if (problem) throw invalid(problem);
    if (!sameVersion(info, expected) || !(await inspectModeDirectory(dirname(path)))) {
      throw invalid("changed while being opened");
    }
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const chunk = await handle.read(bytes, length, bytes.length - length, null);
      if (chunk.bytesRead === 0) break;
      length += chunk.bytesRead;
    }
    if (length !== info.size || !sameVersion(info, await handle.stat())) throw invalid("changed while being read");
    return { bytes: bytes.subarray(0, length), info };
  } finally {
    await handle.close();
  }
}
