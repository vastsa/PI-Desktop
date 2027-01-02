import type { FsIndexEntry } from "@pi-desktop/shared";

type CachedFileIndex = {
  key: string;
  at: number;
  entries: FsIndexEntry[];
  truncated: boolean;
};

let filesCache: CachedFileIndex | null = null;

export function readComposerFileIndexCache(
  key: string,
  now: number,
  ttlMs: number,
): CachedFileIndex | null {
  if (!filesCache || filesCache.key !== key || now - filesCache.at >= ttlMs) return null;
  return filesCache;
}

export function writeComposerFileIndexCache(next: CachedFileIndex): void {
  filesCache = next;
}

export function clearComposerFileIndexCache(): void {
  filesCache = null;
}
