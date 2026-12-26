import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { IconBranch, IconChevronUp } from "../../../components/icons";
import { Panel, TooltipButton } from "../../../components/ui";
import {
  CONTEXT_CARD_MAX_WIDTH,
  CONTEXT_CARD_MIN_WIDTH,
  clampContextCardWidth,
  readSavedContextCardWidth,
  saveContextCardWidth,
  startContextCardResize,
} from "./context-card-resize";

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  } catch {
    return false;
  }
}

/** Outside clicks, focus changes and Escape do not dismiss this card. */
export const ContextCardSurface = memo(function ContextCardSurface({
  id,
  trigger,
  focusOnOpen,
  hidden = false,
  onClose,
  branch,
  children,
}: {
  id: string;
  trigger: RefObject<HTMLButtonElement | null>;
  focusOnOpen: boolean;
  hidden?: boolean;
  onClose: (restoreFocus: boolean) => void;
  branch?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const activeResizeCancel = useRef<(() => void) | null>(null);
  const [userWidth, setUserWidth] = useState<number | null>(() => readSavedContextCardWidth());
  const [measuredWidth, setMeasuredWidth] = useState<number>(340);
  const [resizing, setResizing] = useState(false);

  // Symmetric exit motion when motion is enabled; instant hide under reduced-motion.
  const [closing, setClosing] = useState(false);
  const prevHiddenRef = useRef(hidden);
  useLayoutEffect(() => {
    const wasHidden = prevHiddenRef.current;
    prevHiddenRef.current = hidden;
    if (!wasHidden && hidden && !prefersReducedMotion()) {
      setClosing(true);
    } else if (!hidden && closing) {
      setClosing(false);
    }
  }, [hidden, closing]);

  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => setClosing(false), 220);
    return () => window.clearTimeout(timer);
  }, [closing]);

  useEffect(() => () => { activeResizeCancel.current?.(); }, []);

  useLayoutEffect(() => {
    const el = panel.current;
    if (hidden || !el) return;
    const syncWidth = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setMeasuredWidth(w);
    };
    syncWidth();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncWidth) : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [hidden]);

  useLayoutEffect(() => {
    if (focusOnOpen && !hidden && (document.activeElement === trigger.current || document.activeElement === document.body)) {
      panel.current?.focus({ preventScroll: true });
    }
  }, [focusOnOpen, hidden, trigger]);

  const handleResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !panel.current) return;
    event.preventDefault();
    event.stopPropagation();
    const surfaceEl = panel.current;
    const handleEl = event.currentTarget;
    const pointerId = event.pointerId;
    const paneEl = surfaceEl.parentElement;
    const paneWidth = paneEl?.clientWidth ?? window.innerWidth;
    const startWidth = Math.round(surfaceEl.getBoundingClientRect().width);
    const previousWidth = userWidth;
    const rtl = getComputedStyle(surfaceEl).direction === "rtl";
    let captured = false;
    try {
      handleEl.setPointerCapture(pointerId);
      captured = true;
    } catch {
      // Synthetic pointer events in tests may not support capture.
    }
    setResizing(true);
    activeResizeCancel.current?.();
    activeResizeCancel.current = startContextCardResize({
      startClientX: event.clientX,
      startWidth,
      paneWidth,
      rtl,
      releaseCapture: () => {
        if (!captured) return;
        captured = false;
        try {
          if (handleEl.hasPointerCapture?.(pointerId)) handleEl.releasePointerCapture(pointerId);
        } catch {
          // Ignore already-released capture.
        }
      },
      onWidth: next => setUserWidth(next),
      onEnd: (finalWidth, cancelled) => {
        activeResizeCancel.current = null;
        setResizing(false);
        if (cancelled) {
          setUserWidth(previousWidth);
          return;
        }
        if (finalWidth !== null) {
          setUserWidth(finalWidth);
          saveContextCardWidth(finalWidth);
        }
      },
    });
  }, [userWidth]);

  const handleResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!panel.current) return;
    const paneWidth = panel.current.parentElement?.clientWidth ?? window.innerWidth;
    const currentWidth = userWidth ?? Math.round(panel.current.getBoundingClientRect().width);
    const rtl = getComputedStyle(panel.current).direction === "rtl";
    const step = event.shiftKey ? 32 : 16;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const widen = rtl ? event.key === "ArrowRight" : event.key === "ArrowLeft";
      const next = clampContextCardWidth(currentWidth + (widen ? step : -step), paneWidth);
      setUserWidth(next);
      saveContextCardWidth(next);
    } else if (event.key === "Home") {
      event.preventDefault();
      setUserWidth(null);
      saveContextCardWidth(null);
    } else if (event.key === "End") {
      event.preventDefault();
      const next = clampContextCardWidth(CONTEXT_CARD_MAX_WIDTH, paneWidth);
      setUserWidth(next);
      saveContextCardWidth(next);
    }
  }, [userWidth]);

  const handleResizeDoubleClick = useCallback(() => {
    setUserWidth(null);
    saveContextCardWidth(null);
  }, []);

  const domHidden = hidden && !closing;
  const surfaceStyle: (CSSProperties & { "--context-card-user-width"?: string }) | undefined =
    userWidth !== null ? { "--context-card-user-width": `${userWidth}px` } : undefined;

  return (
    <div
      ref={panel}
      id={id}
      className="session-context-surface"
      style={surfaceStyle}
      data-closing={closing ? "true" : undefined}
      data-resizing={resizing ? "true" : undefined}
      hidden={domHidden}
      inert={hidden || undefined}
      aria-hidden={hidden || undefined}
      role="dialog"
      aria-labelledby={`${id}-title`}
      tabIndex={-1}
      onAnimationEnd={(event) => {
        if (closing && event.target === panel.current) setClosing(false);
      }}
    >
      <Panel className="session-context-card">
        <header className="session-context-heading">
          <div>
            <h2 id={`${id}-title`}>{t("chat.contextCard.title")}</h2>
            {branch ? (
              <p className="session-context-branch" title={`${t("chat.contextCard.branch")}: ${branch}`}>
                <IconBranch size={12} aria-hidden />
                <span dir="auto">{branch}</span>
              </p>
            ) : null}
          </div>
          {/* The header toggle reopens it, so the card folds away rather than closing. */}
          <TooltipButton
            type="button"
            className="session-context-open"
            tooltip={t("chat.contextCard.collapse")}
            onClick={() => onClose(true)}
          >
            <IconChevronUp size={15} />
          </TooltipButton>
        </header>
        <div className="session-context-body">{children}</div>
      </Panel>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("chat.contextCard.resize")}
        aria-valuemin={CONTEXT_CARD_MIN_WIDTH}
        aria-valuemax={CONTEXT_CARD_MAX_WIDTH}
        aria-valuenow={userWidth ?? measuredWidth}
        tabIndex={hidden ? -1 : 0}
        className="session-context-resize"
        onPointerDown={handleResizePointerDown}
        onKeyDown={handleResizeKeyDown}
        onDoubleClick={handleResizeDoubleClick}
      />
    </div>
  );
});
