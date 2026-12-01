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

/**
 * True for local identities that are known to be case-insensitive: Windows
 * drive paths (`C:/...`) and UNC paths (`//server/share`). Remote identities
 * and POSIX local paths stay exact, including siblings such as `/srv/App`
 * and `/srv/app`.
 */
export function isCaseInsensitiveLocalIdentity(path: string): boolean {
  if (path.startsWith(REMOTE_PROJECT_PREFIX) || path.startsWith(REMOTE_COLLAPSE_PREFIX)) {
    return false;
  }
  return /^[A-Za-z]:(?:\/|$)/.test(path) || path.startsWith("//");
}

/** Remote identities and case-sensitive local paths keep their exact spelling. */
export function isCaseSensitiveProjectIdentity(path: string): boolean {
  return !isCaseInsensitiveLocalIdentity(path);
}

/**
 * Identity key for sidebar maps, preference records, and path equality.
 *
 * Only known case-insensitive local identities are folded, and the fold is
 * locale-independent so persistence keys do not follow the system locale.
 * Remote and case-sensitive local paths keep their exact spelling.
 */
export function projectPathKey(projectPath?: string | null): string | null {
  const normalized = normalizeProjectPath(projectPath);
  if (!normalized || isCaseSensitiveProjectIdentity(normalized)) return normalized;
  return normalized.toLowerCase();
}

/** True when two sidebar/project paths refer to the same local or remote identity. */
export function sameProjectPath(
  left?: string | null,
  right?: string | null,
): boolean {
  const a = normalizeProjectPath(left);
  const b = normalizeProjectPath(right);
  if (a === null || b === null) return a === b;
  if (isCaseInsensitiveLocalIdentity(a) && isCaseInsensitiveLocalIdentity(b)) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}
