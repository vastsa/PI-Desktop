import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";

import { RacpError } from "@pi-desktop/agent-host";

import type { HostSessionRecord } from "./host-ports.js";
import { collectWorkspaceDiff } from "./workspace-diff.js";
import { listDir, readOpenableFile, readWorkspaceFile } from "./workspace-files.js";

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Directory names never offered by the folder picker. */
const HIDDEN_BROWSE_NAMES = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".Trash",
]);
const MAX_BROWSE_ENTRIES = 500;

/** The real path of an existing directory. */
export async function canonicalDirectory(path: string): Promise<string> {
  if (!isAbsolute(path))
    throw new RacpError("INVALID_ARGUMENT", "path must be absolute");
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new RacpError("REMOTE_PATH_NOT_FOUND", `no such directory: ${path}`);
  }
  const info = await stat(real).catch(() => null);
  if (!info?.isDirectory())
    throw new RacpError("REMOTE_PATH_NOT_FOUND", `not a directory: ${path}`);
  return real;
}

/** Directories under `path` for a remote folder picker, never outside `root`. */
export async function browseDirectories(
  path: string | undefined, root: string = homedir(),
): Promise<{ path: string; parent?: string; entries: Array<{ name: string; path: string }> }> {
  const target = await canonicalDirectory(path ?? root);
  const rootReal = await realpath(root).catch(() => root);
  if (
    target !== rootReal &&
    !target.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep)
  ) {
    throw new RacpError(
      "REMOTE_PATH_FORBIDDEN",
      "path is outside the browsable root",
    );
  }
  const dirents = await readdir(target, { withFileTypes: true }).catch(
    () => {
      throw new RacpError("REMOTE_PATH_FORBIDDEN", `cannot read ${target}`);
    },
  );
  const entries = dirents
    .filter(
      (dirent) =>
        dirent.isDirectory() &&
        !HIDDEN_BROWSE_NAMES.has(dirent.name) &&
        !dirent.name.startsWith("."),
    )
    .map((dirent) => ({
      name: dirent.name,
      path: join(target, dirent.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_BROWSE_ENTRIES);
  const parent = target === rootReal ? undefined : dirname(target);
  return { path: target, ...(parent ? { parent } : {}), entries };
}

/** Reads against a session's durable root (and its own scratch/attachments when `dataDir` is given). */
export function sessionWorkspaceAccess(
  getSession: (sessionId: string) => Promise<HostSessionRecord>,
  options?: { dataDir?: string },
) {
  async function sessionRoot(sessionId: string): Promise<string> {
    const root = (await getSession(sessionId)).projectPath?.trim();
    if (!root) throw new RacpError("CONFLICT", "the session has no project root");
    if (root.startsWith("remote-project:")) throw new RacpError("CAPABILITY_UNAVAILABLE", "the workspace is on another machine");
    return root;
  }
  const forbidden = (error: unknown): never => {
    const message = error instanceof Error ? error.message : String(error);
    if (/escapes workspace root|outside allowed roots/.test(message))
      throw new RacpError("REMOTE_PATH_FORBIDDEN", message);
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
      throw new RacpError("REMOTE_PATH_NOT_FOUND", message);
    if (/not a file/.test(message))
      throw new RacpError("INVALID_ARGUMENT", message);
    throw new RacpError("INTERNAL", message);
  };
  return {
    async list(sessionId: string, path: string) {
      return { entries: await listDir(await sessionRoot(sessionId), path).catch(forbidden) };
    },
    async read(sessionId: string, path: string) {
      const root = (await getSession(sessionId)).projectPath?.trim() || null;
      if (root?.startsWith("remote-project:")) {
        throw new RacpError("CAPABILITY_UNAVAILABLE", "the workspace is on another machine");
      }
      const dataDir = options?.dataDir?.trim();
      const extraRoots = dataDir
        ? [
          ...(SAFE_SESSION_ID.test(sessionId) ? [join(dataDir, "scratch", sessionId)] : []),
          join(dataDir, "attachments"),
        ]
        : [];
      if (!root && extraRoots.length === 0) {
        throw new RacpError("CONFLICT", "the session has no project root");
      }
      if (extraRoots.length > 0) {
        return readOpenableFile(path, root, extraRoots).catch(forbidden);
      }
      return readWorkspaceFile(root!, path).catch(forbidden);
    },
    async diff(sessionId: string) {
      return collectWorkspaceDiff(await sessionRoot(sessionId));
    },
  };
}
