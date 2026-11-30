import { samePath } from "@pi-desktop/shared";

/** Host-owned identity for a remote project group; not a filesystem path. */
export const REMOTE_PROJECT_PREFIX = "remote-project:";
/** Collapse-state key prefix for a host project group in sidebar preferences. */
export const REMOTE_COLLAPSE_PREFIX = "remote::";

/**
 * Storage spelling of a project path: forward slashes, no trailing separator,
 * and no Windows extended-length prefix. Case is preserved.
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

/** Remote identities stay case-sensitive; local Windows/macOS spellings do not. */
export function isCaseSensitiveProjectIdentity(path: string): boolean {
  return path.startsWith(REMOTE_PROJECT_PREFIX) || path.startsWith(REMOTE_COLLAPSE_PREFIX);
}

/**
 * Identity key for sidebar maps, preference records, and path equality.
 *
 * Local paths use the same case-insensitive spelling as `samePath` in
 * `@pi-desktop/shared`. Remote project and remote collapse identities keep
 * their exact case so case-sensitive remote paths are not merged.
 */
export function projectPathKey(projectPath?: string | null): string | null {
  const normalized = normalizeProjectPath(projectPath);
  if (!normalized || isCaseSensitiveProjectIdentity(normalized)) return normalized;
  return normalized.toLocaleLowerCase();
}

/** True when two sidebar/project paths refer to the same local or remote identity. */
export function sameProjectPath(
  left?: string | null,
  right?: string | null,
): boolean {
  const a = normalizeProjectPath(left);
  const b = normalizeProjectPath(right);
  if (a === null || b === null) return a === b;
  if (isCaseSensitiveProjectIdentity(a) || isCaseSensitiveProjectIdentity(b)) {
    return a === b;
  }
  return samePath(a, b);
}
