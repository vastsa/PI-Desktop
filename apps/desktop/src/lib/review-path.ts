import type { ReviewChange } from "@pi-desktop/shared";

/**
 * The recorded path vocabulary: a change inside the execution workspace is
 * stored relative to that root, everything else is stored absolute (see
 * `review.rs::prepare_change`). These helpers rebuild the one absolute path a
 * reader and the file openers both need; they never touch the filesystem.
 */
const BACKSLASH = String.fromCharCode(92);

/** True when the recorded path is already absolute (outside approved roots). */
export function isAbsoluteReviewPath(path: string): boolean {
  // Leading slash or backslash is a root-relative path (outside the workspace),
  // matching the Review panel classifier.
  if (path.startsWith("/") || path.startsWith(BACKSLASH)) return true;
  return /^[a-z]:/i.test(path) && (path.charAt(2) === "/" || path.charAt(2) === BACKSLASH);
}

/**
 * True when the recorded change lives outside the execution workspace and so
 * has no internal file-view open (ADR 0341): absolute spellings or a path that
 * escapes its root.
 */
export function isOutsideReviewPath(change: Pick<ReviewChange, "path">): boolean {
  const posix = change.path.split(BACKSLASH).join("/");
  return isAbsoluteReviewPath(change.path) || posix.split("/").includes("..");
}

/**
 * The absolute path a recorded change points at. A workspace-relative path is
 * joined back to the recorded execution root; a missing root leaves the
 * recorded spelling untouched rather than inventing a location.
 */
export function reviewChangeAbsolutePath(
  change: Pick<ReviewChange, "path" | "root">,
): string {
  const path = change.path;
  if (!path || isAbsoluteReviewPath(path)) return path;
  const root = (change.root ?? "").trim();
  if (!root) return path;
  const windowsRoot = root.includes(BACKSLASH) && !root.includes("/");
  const separator = root.endsWith("/") || root.endsWith(BACKSLASH) ? "" : windowsRoot ? BACKSLASH : "/";
  const leaf = path.startsWith("/") || path.startsWith(BACKSLASH) ? path.slice(1) : path;
  return root + separator + leaf;
}
