/**
 * User-resizable width controller for the floating Session Context Card.
 * Width persists globally across sessions (pixel-based, clamped to viewport).
 */
export const CONTEXT_CARD_MIN_WIDTH = 260;
export const CONTEXT_CARD_MAX_WIDTH = 520;
export const CONTEXT_CARD_EDGE_INSET = 24;
export const CONTEXT_CARD_STORAGE_KEY = "pi.desktop.contextCardWidth";

export function clampContextCardWidth(width: number, paneWidth: number): number {
  const availableMax = paneWidth > 0
    ? Math.max(CONTEXT_CARD_MIN_WIDTH, Math.min(CONTEXT_CARD_MAX_WIDTH, Math.floor(paneWidth - CONTEXT_CARD_EDGE_INSET)))
    : CONTEXT_CARD_MAX_WIDTH;
  const rounded = Math.round(width);
  return Math.max(CONTEXT_CARD_MIN_WIDTH, Math.min(availableMax, rounded));
}

export function readSavedContextCardWidth(): number | null {
  try {
    const raw = window.localStorage?.getItem(CONTEXT_CARD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < CONTEXT_CARD_MIN_WIDTH || parsed > CONTEXT_CARD_MAX_WIDTH) {
      return null;
    }
    return Math.round(parsed);
  } catch {
    return null;
  }
}

export function saveContextCardWidth(width: number | null): void {
  try {
    if (width === null) {
      window.localStorage?.removeItem(CONTEXT_CARD_STORAGE_KEY);
    } else {
      const clamped = Math.max(CONTEXT_CARD_MIN_WIDTH, Math.min(CONTEXT_CARD_MAX_WIDTH, Math.round(width)));
      window.localStorage?.setItem(CONTEXT_CARD_STORAGE_KEY, String(clamped));
    }
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
}

export type ContextCardResizeSession = {
  startClientX: number;
  startWidth: number;
  paneWidth: number;
  rtl: boolean;
  onWidth: (width: number) => void;
  onEnd: (finalWidth: number | null, cancelled: boolean) => void;
  releaseCapture?: () => void;
};

/**
 * Starts a pointer-drag resize gesture from the leading edge of the context card.
 * Dragging left widens the card (reversed in RTL), throttled via rAF.
 * Bare clicks with no drag movement leave auto-sizing intact.
 */
export function startContextCardResize(session: ContextCardResizeSession): () => void {
  const docEl = document.documentElement;
  docEl.dataset.contextCardResizing = "true";
  let rafId = 0;
  let pendingWidth: number | null = null;
  let latestWidth = session.startWidth;
  let moved = false;
  let finished = false;

  const flush = () => {
    rafId = 0;
    if (pendingWidth === null || finished) return;
    latestWidth = pendingWidth;
    pendingWidth = null;
    session.onWidth(latestWidth);
  };

  const cleanup = (cancelled: boolean) => {
    if (finished) return;
    finished = true;
    if (rafId) cancelAnimationFrame(rafId);
    delete docEl.dataset.contextCardResizing;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKeyDown, true);
    session.releaseCapture?.();
    session.onEnd(cancelled || !moved ? null : latestWidth, cancelled || !moved);
  };

  const onMove = (event: PointerEvent) => {
    const delta = session.rtl
      ? event.clientX - session.startClientX
      : session.startClientX - event.clientX;
    if (Math.abs(delta) < 2) return;
    moved = true;
    pendingWidth = clampContextCardWidth(session.startWidth + delta, session.paneWidth);
    if (!rafId) rafId = requestAnimationFrame(flush);
  };

  const onUp = () => {
    if (moved && pendingWidth !== null) {
      latestWidth = pendingWidth;
      pendingWidth = null;
      session.onWidth(latestWidth);
    }
    cleanup(!moved);
  };

  const onCancel = () => cleanup(true);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cleanup(true);
    }
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("keydown", onKeyDown, true);
  return () => cleanup(true);
}
