/** Host-owned identity for a remote project group; not a filesystem path. */
export const REMOTE_PROJECT_PREFIX = "remote-project:";
/** Collapse-state key prefix for a host project group in sidebar preferences. */
export const REMOTE_COLLAPSE_PREFIX = "remote::";

/**
 * Storage spelling of a project path: forward slashes, no trailing separator,
 * and no Windows extended-length prefix. Case is preserved.
 *
 * Whether two spellings name the same directory is decided by Host native
 * path resolution (see `04-data-storage.md`, Project path aliases), not by
 * prefix-based case folding in the renderer.
 */
export function normalizeProjectPath(projectPath?: string | null): string | null {
  const value = projectPath?.trim();
  if (!value) return null;

  let normalized = value.replace(/\\/g, "/");
  // Strip the Windows extended-length prefix (`//?/C:/...` → `C:/...`)
  if (/^\/\/\?\/[A-Za-z]:\//.test(normalized)) {
    normalized = normalized.slice(4);
  }
  // Remove trailing slashes but keep the one after a drive letter (e.g. `C:/`)
  normalized = normalized.replace(/(?<![A-Za-z]:)\/+$/, "");
  return normalized || "/";
}

/**
 * Identity key for sidebar maps, preference records, and path equality.
 *
 * The key is the slash-normalized spelling with case preserved, so drive,
 * UNC, WSL, and case-sensitive NTFS paths stay independent until Host
 * resolution proves an alias. Persistence keys do not depend on locale.
 */
export function projectPathKey(projectPath?: string | null): string | null {
  return normalizeProjectPath(projectPath);
}

/** True when two sidebar/project paths share the same normalized spelling. */
export function sameProjectPath(
  left?: string | null,
  right?: string | null,
): boolean {
  const a = normalizeProjectPath(left);
  const b = normalizeProjectPath(right);
  return a === b;
}

/**
 * A Host-confirmed project identity for one raw sidebar spelling, produced by
 * Main from native filesystem resolution plus the projects table
 * (`pi-desktop/project/identities`).
 */
export type HostProjectIdentity = {
  /** The raw spelling the identity was resolved from (exact-match key). */
  raw: string;
  /** Host projects-table row id: the project identity, not a path. */
  id: number | string;
  /** The Host-confirmed spelling of the same project. */
  path: string;
};

/**
 * Resolve a sidebar entry spelling onto the Host project identity Main
 * confirmed for that exact spelling. Matching is by normalized spelling
 * only — the alias question ("do two case-variant spellings name the same
 * directory?") is answered by native path resolution in Main, never by
 * renderer-side case folding. An unconfirmed spelling resolves to `null`
 * and keeps its own independent sidebar entry; remote identities and POSIX
 * paths are never resolved, and drive-letter / UNC / WSL prefixes are never
 * lowercase-folded by the renderer.
 */
export function resolveProjectIdentity(
  rawPath?: string | null,
  identities?: ReadonlyArray<HostProjectIdentity>,
): HostProjectIdentity | null {
  const raw = normalizeProjectPath(rawPath);
  if (!raw) return null;
  // Remote ids are opaque; the Host cannot resolve them to a directory.
  if (raw.startsWith(REMOTE_PROJECT_PREFIX) || raw.startsWith(REMOTE_COLLAPSE_PREFIX)) {
    return null;
  }
  // Only Windows-local identities (drive letters, UNC/WSL UNC forms) are
  // resolved against Host identities; POSIX paths keep their exact spelling.
  if (!/^[A-Za-z]:\//.test(raw) && !raw.startsWith("//")) return null;
  for (const identity of identities ?? []) {
    if (normalizeProjectPath(identity?.raw) === raw) {
      const path = normalizeProjectPath(identity.path);
      return path ? { raw, id: identity.id, path } : null;
    }
  }
  // No Host confirmation for this spelling — keep the raw identity.
  return null;
}
