import type { ContextCardGroup } from "@pi-desktop/shared";
import type { SessionContextFiles, SessionGitContext } from "../../../lib/session-git-context";

/**
 * Bounded per-session SWR display cache (aligned with RETAINED_SESSION_PANE_LIMIT).
 * Stores display text/metadata only — plugin action grants are NEVER reused from
 * cache (`grantsCurrent` always stays `false` until a fresh read mints new grants).
 */
export type CachedSessionContext = {
  key: string;
  git?: SessionGitContext | null;
  files?: SessionContextFiles | null;
  contributed?: readonly ContextCardGroup[];
  gitFetchedAt?: number;
  filesFetchedAt?: number;
  cardsFetchedAt?: number;
};

const MAX_CACHED_SESSIONS = 8;
const cache = new Map<string, CachedSessionContext>();

export function readCachedContext(sessionId: string, key: string): CachedSessionContext | undefined {
  const entry = cache.get(sessionId);
  if (!entry || entry.key !== key) return undefined;
  // Promote hit to MRU.
  cache.delete(sessionId);
  cache.set(sessionId, entry);
  return entry;
}

export function writeCachedContext(sessionId: string, patch: CachedSessionContext): CachedSessionContext {
  const existing = cache.get(sessionId);
  const merged: CachedSessionContext =
    existing && existing.key === patch.key ? { ...existing, ...patch } : { ...patch };
  cache.delete(sessionId);
  cache.set(sessionId, merged);
  while (cache.size > MAX_CACHED_SESSIONS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return merged;
}

export function forgetCachedContext(sessionId: string): void {
  cache.delete(sessionId);
}

export function clearCachedContext(): void {
  cache.clear();
}
