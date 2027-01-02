import { projectPathKey } from "@pi-desktop/shared";

/** The renderer's name for the shared key. */
export const normalizeProjectPath = projectPathKey;

export function samePath(left: string, right: string): boolean {
  const key = normalizeProjectPath(left);
  return key !== null && key === normalizeProjectPath(right);
}

export function matchProjectPath<Entry>(
  entries: readonly Entry[],
  path: string,
  paths: (entry: Entry) => readonly string[],
): Entry | undefined {
  const wanted = normalizeProjectPath(path);
  if (!wanted) return undefined;
  const folded = /^(?:[A-Za-z]:\/|\/\/[^?./][^/]*\/[^/]+)/.test(wanted) ? wanted.toLowerCase() : null;
  let fallback: Entry | undefined;
  let ambiguous = false;
  for (const entry of entries) {
    for (const candidate of paths(entry)) {
      const key = normalizeProjectPath(candidate);
      if (key === wanted) return entry;
      if (folded && key?.toLowerCase() === folded) {
        if (fallback !== undefined && fallback !== entry) ambiguous = true;
        fallback = entry;
      }
    }
  }
  return ambiguous ? undefined : fallback;
}
