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
