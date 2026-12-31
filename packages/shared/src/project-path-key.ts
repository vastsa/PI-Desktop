/**
 * One spelling of a project folder, for keys that outlive it: Desktop's sidebar
 * metadata and every remote view of it. Unlike `normalizeProjectPath`, it folds
 * Windows extended-length prefixes, which older records still carry.
 */
export function projectPathKey(path?: string | null): string | null {
  const value = path?.trim();
  if (!value) return null;
  if (value.startsWith("remote-project:")) return value;
  const normalized = value.replaceAll("\\", "/")
    .replace(/^\/\/\?\/UNC\/(?=[^/]+\/[^/]+)/i, "//")
    .replace(/^\/\/\?\/(?=[A-Za-z]:\/)/, "");
  return normalized.replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
}
