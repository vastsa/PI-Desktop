import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import {
  buildConversationMinimapMarkers,
  shouldRenderConversationMinimap,
  type ConversationMinimapMarker,
} from "../lib/conversation-minimap";
import type { TranscriptEntry } from "../lib/assistant-turns";

/* Dock magnification: reach of the falloff and peak growth factor. */
const MAGNIFY_RADIUS = 46;
const MAGNIFY_BOOST = 1.3;
/* Cursor must be this close to a dash for the popover to pick it. */
const POPOVER_SNAP = 24;
const POPOVER_HEIGHT = 132;
/* Hide the rail until content actually overflows one viewport. */
const OVERFLOW_EPSILON_PX = 1;

export const ConversationMinimap = memo(function ConversationMinimap({
  scrollRef,
  messages,
  hasEarlier = false,
  mountedEntries,
  onNavigate,
  needsNavigation,
  onReleaseFollow,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  messages: UiMessage[];
  hasEarlier?: boolean;
  mountedEntries: readonly TranscriptEntry[];
  onNavigate: (messageId: string) => void;
  needsNavigation: boolean;
  /**
   * Leaves the transcript's follow mode before a dash scrolls to its turn.
   * While follow is still pinned, the jump's scroll carries no input gesture,
   * so the scroller reads it as a layout clamp and re-bottoms the view.
   */
  onReleaseFollow?: () => void;
}) {
  const { t } = useTranslation();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [focused, setFocused] = useState<{ id: string; top: number } | null>(null);
  const [hovered, setHovered] = useState<{
    marker: ConversationMinimapMarker;
    top: number;
  } | null>(null);
  const [overflows, setOverflows] = useState(false);
  const railRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [listTop, setListTop] = useState(0);
  const markerEls = useRef(new Map<string, HTMLButtonElement>());
  const moveRaf = useRef(0);

  /* Cached offsets to avoid O(n) DOM queries on every scroll frame. */
  const cachedOffsetsRef = useRef<{ id: string; offset: number }[]>([]);
  /* Guards to skip setState when value hasn't changed. */
  const activeIdRef = useRef<string | null>(null);
  const overflowsRef = useRef(false);

  const markers = useMemo(
    () => buildConversationMinimapMarkers(messages),
    [messages],
  );
  const markerIdentity = useMemo(
    () => markers.map(marker => marker.id).join("\u0000"),
    [markers],
  );
  const byId = useMemo(() => new Map(markers.map((marker, index) => [marker.id, { marker, index }])), [markers]);
  const markersRef = useRef(byId);
  markersRef.current = byId;
  const visible = shouldRenderConversationMinimap({ markerCount: markers.length, overflows, hasEarlier });
  const pitch = Math.max(8, Math.min(12, Math.floor(height / Math.max(1, markers.length))));
  const scrollTop = Math.min(listTop, Math.max(0, markers.length * pitch - height));
  const start = Math.max(0, Math.floor(scrollTop / pitch) - 5);
  const end = Math.min(markers.length, Math.ceil((scrollTop + height) / pitch) + 5);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || !visible || !height) return;
    const index = activeId ? markersRef.current.get(activeId)?.index : undefined;
    if (index === undefined) return;
    const top = index * pitch;
    if (top < list.scrollTop || top + pitch > list.scrollTop + height) {
      list.scrollTop = Math.max(0, top - height / 2);
      setListTop(list.scrollTop);
    }
  }, [activeId, height, markerIdentity, pitch, visible]);

  /* Recompute cached offsets from DOM. Called on resize / marker changes only. */
  const recomputeOffsets = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      cachedOffsetsRef.current = [];
      return;
    }
    const baseTop = el.getBoundingClientRect().top;
    const markerIds = markersRef.current;
    const out: { id: string; offset: number }[] = [];
    el.querySelectorAll<HTMLElement>("[data-message-id]").forEach((node) => {
      const id = node.dataset.messageId || "";
      if (!markerIds.has(id)) return;
      out.push({
        id,
        offset: node.getBoundingClientRect().top - baseTop + el.scrollTop,
      });
    });
    cachedOffsetsRef.current = out;
  }, [scrollRef]);

  /**
   * Vertical centers of the dashes, in rail-local pixels.
   *
   * Dashes have a CSS-fixed height and magnify horizontally only, so their
   * centers change with the rail's layout, not with the cursor. Measuring them
   * once per layout keeps hover off the critical path: `applyMagnify` runs on
   * every mousemove frame, and reading `offsetTop` there — interleaved with the
   * `--magnify` writes it makes in the same loop — forced a synchronous reflow per
   * dash, so hovering a long conversation's rail cost O(markers) layouts a frame.
   */
  const magnifyCentersRef = useRef<{ id: string; center: number }[]>([]);

  const measureMagnifyCenters = useCallback(() => {
    const centers: { id: string; center: number }[] = [];
    const list = listRef.current;
    const base = list ? list.offsetTop - list.scrollTop : 0;
    // Read-only pass: no style writes, so layout is computed at most once.
    for (const [id, btn] of markerEls.current) {
      centers.push({ id, center: base + btn.offsetTop + btn.offsetHeight / 2 });
    }
    centers.sort((a, b) => a.center - b.center);
    magnifyCentersRef.current = centers;
  }, []);

  useLayoutEffect(measureMagnifyCenters, [measureMagnifyCenters, listTop, height, pitch, markerIdentity]);

  /* Use cached offsets + binary search for O(log n) active tracking. */
  const updateActive = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const offsets = cachedOffsetsRef.current;
    if (offsets.length === 0) {
      if (activeIdRef.current !== null) {
        activeIdRef.current = null;
        setActiveId(null);
      }
      return;
    }
    const anchor = el.scrollTop + el.clientHeight * 0.3;
    // Binary search for the last offset <= anchor
    let lo = 0;
    let hi = offsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (offsets[mid].offset <= anchor) lo = mid;
      else hi = mid - 1;
    }
    const id = offsets[lo].id;
    if (id !== activeIdRef.current) {
      activeIdRef.current = id;
      setActiveId(id);
    }
  }, [scrollRef]);

  const updateOverflow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      if (overflowsRef.current) {
        overflowsRef.current = false;
        setOverflows(false);
      }
      return;
    }
    // One-page content has no scroll range; the rail is only useful when overflowing.
    const nowOverflows = el.scrollHeight - el.clientHeight > OVERFLOW_EPSILON_PX;
    if (nowOverflows !== overflowsRef.current) {
      overflowsRef.current = nowOverflows;
      setOverflows(nowOverflows);
    }
  }, [scrollRef]);

  useEffect(() => {
    recomputeOffsets();
    updateOverflow();
    measureMagnifyCenters();
  }, [markerIdentity, mountedEntries, measureMagnifyCenters, recomputeOffsets, updateOverflow]);

  /* Dash centers follow the rail's own box, which is not driven by the marker
     set or the window alone: the rail's height is derived from
     `--composer-dock-height`, which the composer republishes as its draft grows.
     Observing the rail catches every cause, so magnification never tracks stale
     positions. */
  useEffect(() => {
    const rail = railRef.current;
    if (!rail || typeof ResizeObserver === "undefined") return;
    setHeight(rail.clientHeight);
    let frame = 0;
    const observer = new ResizeObserver(() => {
      setHeight(rail.clientHeight);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measureMagnifyCenters);
    });
    observer.observe(rail);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
    // `overflows` gates whether the rail is mounted at all, so the observer has
    // to be reattached when it returns.
  }, [measureMagnifyCenters, visible]);

  useEffect(() => {
    updateActive();
  }, [markerIdentity, mountedEntries, updateActive]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let scrollRaf = 0;
    let resizeRaf = 0;
    const scheduleScroll = () => {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = requestAnimationFrame(() => {
        updateActive();
        updateOverflow();
      });
    };
    const scheduleResize = () => {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        recomputeOffsets();
        updateActive();
        updateOverflow();
        // The rail's gap is marker-count dependent and its height follows the
        // composer, so dash centers move without the marker set changing.
        measureMagnifyCenters();
      });
    };
    // Initial offset computation
    recomputeOffsets();
    el.addEventListener("scroll", scheduleScroll, { passive: true });
    // Streamed content can change layout between marker identity changes.
    const content = el.firstElementChild;
    const ro =
      content && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(scheduleResize)
        : null;
    if (ro && content) ro.observe(content);
    // Viewport resizes can create or remove overflow without content changes.
    window.addEventListener("resize", scheduleResize);
    return () => {
      el.removeEventListener("scroll", scheduleScroll);
      ro?.disconnect();
      cancelAnimationFrame(scrollRaf);
      cancelAnimationFrame(resizeRaf);
      window.removeEventListener("resize", scheduleResize);
    };
  }, [measureMagnifyCenters, scrollRef, updateActive, updateOverflow, recomputeOffsets]);

  const jumpTo = useCallback(
    (id: string) => {
      const el = scrollRef.current;
      if (!el) return;
      const target = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
      if (!target || needsNavigation) {
        onNavigate(id);
        return;
      }
      // Leaving follow mode is part of the jump, not a side effect: a scroll
      // with no input gesture behind it is read as a layout clamp, and follow
      // would re-bottom the transcript before the reader saw the turn.
      onReleaseFollow?.();
      const reduceMotion = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      el.scrollTo({
        top: Math.max(0, el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - 24),
        behavior: reduceMotion ? "auto" : "smooth",
      });
    },
    [scrollRef, needsNavigation, onNavigate, onReleaseFollow],
  );

  /* Dock magnification, applied imperatively so mousemove never re-renders.
   * Dash buttons keep a fixed height, so scaling is layout-stable. Centers come
   * from the cached measurement: writing `--magnify` while reading `offsetTop`
   * in the same loop would force one layout per dash on every hover frame. */
  const applyMagnify = useCallback((cursorY: number | null) => {
    const centers = magnifyCentersRef.current;
    if (centers.length === 0) {
      // Nothing measured yet (first frame after mount): fall back to a
      // measurement rather than skipping the effect the user asked for.
      measureMagnifyCenters();
    }
    let nearest: { id: string; dist: number; center: number } | null = null;
    for (const { id, center } of magnifyCentersRef.current) {
      const btn = markerEls.current.get(id);
      if (!btn) continue;
      let scale = 1;
      if (cursorY != null) {
        const dist = Math.abs(center - cursorY);
        if (dist < MAGNIFY_RADIUS) {
          scale = 1 + MAGNIFY_BOOST * Math.cos((dist / MAGNIFY_RADIUS) * (Math.PI / 2));
        }
        if (dist <= POPOVER_SNAP && (!nearest || dist < nearest.dist)) {
          nearest = { id, dist, center };
        }
      }
      btn.style.setProperty("--magnify", scale.toFixed(3));
    }
    if (nearest) {
      const marker = markersRef.current.get(nearest.id)?.marker;
      const rail = railRef.current;
      if (marker && rail) {
        const top = Math.min(
          Math.max(nearest.center - 36, 0),
          Math.max(rail.clientHeight - POPOVER_HEIGHT, 0),
        );
        setHovered((prev) =>
          prev?.marker.id === marker.id && prev.top === top
            ? prev
            : { marker, top },
        );
        return;
      }
    }
    setHovered(null);
  }, [measureMagnifyCenters]);

  const handleMouseMove = useCallback(
    (event: React.MouseEvent) => {
      const rail = railRef.current;
      if (!rail) return;
      const y = event.clientY - rail.getBoundingClientRect().top;
      cancelAnimationFrame(moveRaf.current);
      moveRaf.current = requestAnimationFrame(() => applyMagnify(y));
    },
    [applyMagnify],
  );

  const handleMouseLeave = useCallback(() => {
    cancelAnimationFrame(moveRaf.current);
    applyMagnify(null);
  }, [applyMagnify]);

  useEffect(() => () => cancelAnimationFrame(moveRaf.current), []);

  if (!visible) return null;
  const label = (marker: ConversationMinimapMarker) =>
    t(marker.role === "user" ? "chat.userMessage" : "chat.assistantMessage");
  const preview = byId.get(hovered?.marker.id ?? focused?.id ?? "")?.marker;
  const previewTop = hovered?.top ?? focused?.top ?? 0;

  return (
    <nav
      className="minimap-rail"
      ref={railRef}
      aria-label={t("chat.minimap")}
      style={
        {
          "--minimap-pitch": `${pitch}px`,
        } as CSSProperties
      }
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
    >
      <div className="minimap-list" ref={listRef} onScroll={event => {
        setListTop(event.currentTarget.scrollTop);
        handleMouseLeave();
      }}>
        <div className="minimap-track" style={{ height: markers.length * pitch }}>
          {markers.slice(start, end).map((marker, offset) => (
            <button
              key={marker.id}
              type="button"
              data-outline-id={marker.id}
              style={{ top: (start + offset) * pitch }}
              ref={(node) => {
                if (node) markerEls.current.set(marker.id, node);
                else markerEls.current.delete(marker.id);
              }}
              className={`minimap-marker ${marker.role} ${marker.id === activeId ? "active" : ""}`}
              aria-label={label(marker)}
              aria-current={marker.id === activeId ? "true" : undefined}
              onFocus={event => {
                const top = event.currentTarget.getBoundingClientRect().top - (railRef.current?.getBoundingClientRect().top ?? 0);
                setFocused({ id: marker.id, top: Math.max(0, Math.min(height - POPOVER_HEIGHT, top - 36)) });
              }}
              onBlur={() => setFocused(null)}
              onClick={event => {
                if (event.detail > 0) setFocused(null);
                jumpTo(marker.id);
              }}
            />
          ))}
        </div>
      </div>
      {preview?.preview ? (
        <div
          className="minimap-popover"
          role="tooltip"
          style={{ top: `${previewTop}px` }}
        >
          <div className="minimap-popover-role">
            {label(preview)}
          </div>
          <div className="minimap-popover-text">{preview.preview}</div>
        </div>
      ) : null}
    </nav>
  );
});
