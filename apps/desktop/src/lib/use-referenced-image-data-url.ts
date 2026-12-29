import { createContext, createElement, useContext, useEffect, useState, type ReactNode } from "react";
import { sessionAllows } from "./remote-session-safety";
import { useSlotSessionId } from "../plugins/renderer-slots/use-slots";
import { api } from "./api";
import { useAppStore } from "../stores/app-store";

/**
 * Immutable attachment blobs can share bytes across references. Mutable
 * paths may share only within one mounted message/gallery — its inline
 * image and viewer must agree, but a subsequent reply must read again.
 * Keep workspace, session and MIME context in both kinds of cache keys.
 */
const ImageReadScope = createContext<string | null>(null);
let nextScope = 0;

export function ReferencedImageScope({ children }: { children: ReactNode }) {
  // A cache token must identify this mount, not a React tree position.
  // Never recycle a token while entries from an earlier mount can survive.
  const [scope] = useState(() => String(++nextScope));
  return createElement(ImageReadScope.Provider, { value: scope }, children);
}

const dataUrlCache = new Map<string, string>();
const DATA_URL_CACHE_ENTRIES = 50;
const DATA_URL_CACHE_MAX_BYTES = 40 * 1024 * 1024;
let dataUrlCacheBytes = 0;

function cacheKey(workspaceRoot: string | null, ref: string, mimeType?: string): string {
  return `${workspaceRoot ?? ""}\u0000${ref}\u0000${mimeType ?? ""}`;
}

function rememberDataUrl(key: string, dataUrl: string) {
  const existing = dataUrlCache.get(key);
  if (existing !== undefined) {
    dataUrlCacheBytes -= existing.length;
    dataUrlCache.delete(key);
  }
  dataUrlCacheBytes += dataUrl.length;
  dataUrlCache.set(key, dataUrl);
  while (
    dataUrlCache.size > DATA_URL_CACHE_ENTRIES ||
    dataUrlCacheBytes > DATA_URL_CACHE_MAX_BYTES
  ) {
    const oldest = dataUrlCache.keys().next().value;
    if (oldest === undefined) break;
    const value = dataUrlCache.get(oldest);
    if (value !== undefined) dataUrlCacheBytes -= value.length;
    dataUrlCache.delete(oldest);
  }
}

/**
 * Load a contained image ref into a bounded data URL. Host containment
 * (workspace, scratch, attachments) is the gate; failures resolve to null.
 */
export function useReferencedImageDataUrl(
  ref: string | null | undefined,
  mimeType?: string,
): string | null {
  const paneSessionId = useSlotSessionId();
  const sessionId = useAppStore((s) => paneSessionId || s.activeSessionId);
  const localToolsAllowed = useAppStore((s) => {
    const id = paneSessionId || s.activeSessionId;
    return sessionAllows(s.sessions.find((item) => item.id === id) ?? (id?.startsWith("remote:") ? { id } : undefined), "canUseLocalTools");
  });
  const workspaceRoot = useAppStore((s) => localToolsAllowed ? s.workspace?.path ?? null : null);
  const normalizedRef = typeof ref === "string" ? ref.trim() : "";
  const scope = useContext(ImageReadScope);
  const attachment = /^attachments\/[0-9a-f]{64}$/i.test(normalizedRef.replace(/\\/g, "/"));
  const cacheScope = attachment ? "attachment" : scope;
  const cacheable = cacheScope !== null;
  const requestedKey = localToolsAllowed && normalizedRef && !/^(?:https?|data|blob):/i.test(normalizedRef)
    ? `${cacheScope ?? ""}\u0000${cacheKey(sessionId ? `${workspaceRoot ?? ""}:${sessionId}` : workspaceRoot, normalizedRef, mimeType)}`
    : null;
  const [resolved, setResolved] = useState<{ key: string; dataUrl: string | null }>({
    key: "", dataUrl: null,
  });
  useEffect(() => {
    if (!requestedKey) {
      setResolved({ key: "", dataUrl: null });
      return;
    }
    const cached = cacheable ? dataUrlCache.get(requestedKey) : undefined;
    if (cached !== undefined) {
      setResolved({ key: requestedKey, dataUrl: cached });
      return;
    }
    let current = true;
    setResolved({ key: requestedKey, dataUrl: null });
    void api
      .fsReadImageDataUrl(normalizedRef, mimeType, sessionId)
      .then((result) => {
        const next = result.kind === "image" && result.dataUrl ? result.dataUrl : null;
        if (next && cacheable) rememberDataUrl(requestedKey, next);
        if (current) setResolved({ key: requestedKey, dataUrl: next });
      })
      .catch(() => {
        if (current) setResolved({ key: requestedKey, dataUrl: null });
      });
    return () => {
      current = false;
    };
  }, [requestedKey, normalizedRef, mimeType, sessionId, cacheable]);
  if (!requestedKey) return null;
  const cached = cacheable ? dataUrlCache.get(requestedKey) : undefined;
  return cached ?? (resolved.key === requestedKey ? resolved.dataUrl : null);
}
