import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  captureTranscriptReadingPosition,
  isTranscriptReadingAnchorVisible,
  restoreTranscriptReadingPosition,
  type TranscriptReadingPosition,
} from "../../../../lib/transcript-reading-position";
import {
  captureTranscriptTextAnchor,
  isTranscriptTextAnchorInViewport,
  resolveTranscriptTextAnchor,
  transcriptReaderMovement,
  type TranscriptTextAnchor,
} from "../../../../lib/transcript-reading-anchor";

type Hold = {
  position: TranscriptReadingPosition;
  rowHeight: number;
  point?: TranscriptTextAnchor;
  settled: boolean;
  stableFrames: number;
  page: boolean;
  windowSize: number;
  sourceHead?: string;
  alignedHead?: string;
  height: number;
  top: number;
  viewport: number;
  scroller: HTMLDivElement;
};

const layoutChanged = (held: Hold, sourceHead: string | undefined) =>
  held.height !== held.scroller.scrollHeight || held.viewport !== held.scroller.clientHeight ||
  held.alignedHead !== sourceHead;

function messageRow(content: HTMLElement, position: TranscriptReadingPosition) {
  const id = CSS.escape(position.messageId ?? "");
  return content.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
    ?? content.querySelector<HTMLElement>(`[data-minimap-id="${id}"]`);
}

function contentPoint(scroller: HTMLElement, content: HTMLElement, position: TranscriptReadingPosition) {
  return captureTranscriptTextAnchor(scroller, messageRow(content, position));
}

/** Single-flight page IO and pre-paint anchoring follow the reader's newest
 * position without blocking input. Cancelled IO cannot acquire a newer target. */
export function useTranscriptHistoryPaging({ scrollRef, contentRef, visible, sourceHead, canRetain, onStart, onPosition, onSettled }: {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  visible: boolean;
  sourceHead: string | undefined;
  canRetain: (paging: boolean) => boolean;
  onStart: () => void;
  onPosition: (top: number) => void;
  onSettled: () => void;
}) {
  const holdRef = useRef<Hold | null>(null);
  // Request ownership ends after settlement; reading ownership lasts until
  // explicit navigation, follow, hide, or unmount takes the viewport back.
  const readingRef = useRef<Hold | null>(null);
  const resizeRef = useRef<ResizeObserver | null>(null);
  const observedRowsRef = useRef(new Set<HTMLElement>());
  const inFlightRef = useRef(false);
  const frameRef = useRef(0);
  const autoBlockedRef = useRef(false);
  const latencyRef = useRef(250);
  const readLatency = useCallback(() => latencyRef.current, []);
  const sourceHeadRef = useRef(sourceHead);
  sourceHeadRef.current = sourceHead;
  const retry = useCallback(() => { autoBlockedRef.current = false; }, []);
  const [phase, setPhase] = useState<"idle" | "mount" | "page">("idle");
  const [, refresh] = useState(0);
  const callbacks = useRef({ canRetain, onStart, onPosition, onSettled });
  callbacks.current = { canRetain, onStart, onPosition, onSettled };
  const readingHold = useCallback(() => {
    if (!callbacks.current.canRetain(holdRef.current !== null)) {
      readingRef.current = null;
      return null;
    }
    if (holdRef.current) return holdRef.current;
    return readingRef.current;
  }, []);

  const dropHold = useCallback(() => {
    holdRef.current = null;
    readingRef.current = null;
    cancelAnimationFrame(frameRef.current);
    frameRef.current = 0;
  }, []);
  const cancel = useCallback(() => {
    dropHold();
    setPhase("idle");
  }, [dropHold]);
  const captureHold = useCallback((windowSize: number, page = false): Hold | null => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return null;
    const position = captureTranscriptReadingPosition(scroller, content, false, windowSize)
      ?? { pinned: false, offset: 0, scrollTop: scroller.scrollTop, windowSize };
    const row = messageRow(content, position);
    return { position, rowHeight: row?.getBoundingClientRect().height ?? 0, point: captureTranscriptTextAnchor(scroller, row), settled: false, stableFrames: 0, page, windowSize,
      sourceHead: sourceHeadRef.current, alignedHead: sourceHeadRef.current,
      height: scroller.scrollHeight, top: scroller.scrollTop, viewport: scroller.clientHeight, scroller };
  }, [contentRef, scrollRef]);
  const isHeld = useCallback(() => holdRef.current !== null, []);
  const track = useCallback((windowSize = 0) => {
    let held = readingHold();
    if (!held && callbacks.current.canRetain(false)) {
      held = captureHold(windowSize);
      readingRef.current = held;
    }
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!held || !scroller || !content) return;
    // Retain the same readable message across a gesture. Switching immediately
    // to a newly exposed, estimated row lets its late layout move the text away.
    const movement = transcriptReaderMovement(held.top, scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight);
    held.position = { ...held.position, offset: held.position.offset - movement, scrollTop: scroller.scrollTop };
    if (held.point) held.point.offset -= movement;
    const unchangedLayout = !layoutChanged(held, sourceHeadRef.current);
    const rowVisible = unchangedLayout && held.rowHeight > 0
      ? held.position.offset < scroller.clientHeight && held.position.offset + held.rowHeight > 0
      : isTranscriptReadingAnchorVisible(scroller, content, held.position);
    if (unchangedLayout && !rowVisible) {
      const position = captureTranscriptReadingPosition(scroller, content, false, held.windowSize);
      if (position) {
        const row = messageRow(content, position);
        held.position = position;
        held.rowHeight = row?.getBoundingClientRect().height ?? 0;
        held.point = captureTranscriptTextAnchor(scroller, row);
      }
    }
    if (unchangedLayout && (!held.point || !isTranscriptTextAnchorInViewport(held.point, scroller.clientHeight))) {
      held.point = contentPoint(scroller, content, held.position);
    }
    held.top = scroller.scrollTop;
    return held.position;
  }, [captureHold, contentRef, readingHold, scrollRef]);
  const restore = useCallback((rowResized = false) => {
    const held = readingHold();
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!held || !scroller || !content) return false;
    const changed = layoutChanged(held, sourceHeadRef.current);
    if (!holdRef.current && !changed && !rowResized) return false;
    track();
    const before = scroller.scrollTop;
    const row = messageRow(content, held.position);
    const rect = held.point && resolveTranscriptTextAnchor(row, held.point);
    if (held.point && rect) {
      held.point.height = rect.height;
      const delta = rect.top - scroller.getBoundingClientRect().top - held.point.offset;
      const target = scroller.scrollTop + delta;
      if (Math.abs(delta) > 0.5) scroller.scrollTop = target;
      // A physically unreachable text offset must not cause repeated writes.
      if (target < 0 || target > scroller.scrollHeight - scroller.clientHeight) {
        held.point.offset += target - scroller.scrollTop;
      }
    } else {
      restoreTranscriptReadingPosition(scroller, content, held.position);
      held.point = contentPoint(scroller, content, held.position);
    }
    const rowRect = row?.getBoundingClientRect();
    if (rowRect) held.position = { ...held.position, offset: rowRect.top - scroller.getBoundingClientRect().top };
    held.rowHeight = rowRect?.height ?? 0;
    held.height = scroller.scrollHeight;
    held.viewport = scroller.clientHeight;
    held.alignedHead = sourceHeadRef.current;
    held.top = scroller.scrollTop;
    if (Math.abs(scroller.scrollTop - before) > 1) held.stableFrames = 0;
    callbacks.current.onPosition(scroller.scrollTop);
    return changed || Math.abs(scroller.scrollTop - before) > 0.5;
  }, [contentRef, readingHold, scrollRef, track]);

  const run = useCallback((action: () => void | Promise<void>, windowSize: number, page = false) => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (holdRef.current || inFlightRef.current || autoBlockedRef.current || !scroller || !content) return;
    const hold = captureHold(windowSize, page);
    if (!hold) return;
    holdRef.current = hold; // Synchronous: two scroll events cannot start two pages.
    inFlightRef.current = true;
    callbacks.current.onStart();
    setPhase(page ? "page" : "mount");
    const startedAt = performance.now();
    const finish = () => {
      inFlightRef.current = false;
      if (holdRef.current !== hold) return;
      if (page) latencyRef.current = Math.min(2000, Math.max(latencyRef.current * 0.75, performance.now() - startedAt));
      hold.settled = true;
      // IO resolution is not a DOM commit. Render current history rather than
      // consuming an anchor on messages.length while deferred rows are stale.
      refresh(value => value + 1);
    };
    try {
      const result = action();
      void Promise.resolve(result).then(finish, (error: unknown) => {
        if (holdRef.current === hold) autoBlockedRef.current = true;
        finish();
        console.error("Transcript history page failed", error);
      });
    } catch (error) {
      if (holdRef.current === hold) autoBlockedRef.current = true;
      finish();
      console.error("Transcript history page failed", error);
    }
  }, [captureHold, contentRef, scrollRef]);

  // Correct React commits synchronously, before paint, not on raw source length.
  useLayoutEffect(() => {
    if (!visible) { cancel(); return; }
    restore();
    const hold = holdRef.current;
    if (!hold) return;
    if (frameRef.current) return;
    const align = () => {
      frameRef.current = 0;
      if (holdRef.current !== hold) return;
      const scroller = scrollRef.current;
      if (!scroller) return;
      const before = scroller.scrollTop;
      restore();
      const changed = Math.abs(scroller.scrollTop - before) > 1;
      hold.stableFrames = hold.settled && !changed ? hold.stableFrames + 1 : 0;
      if (hold.stableFrames >= 3) {
        // A failed/empty read must not loop at an unchanged visible boundary.
        if (hold.page && hold.sourceHead === sourceHeadRef.current) autoBlockedRef.current = true;
        dropHold();
        readingRef.current = hold;
        setPhase("idle");
        callbacks.current.onSettled();
        return;
      }
      frameRef.current = requestAnimationFrame(align);
    };
    frameRef.current = requestAnimationFrame(align);
  });

  // content-visibility estimates and late row measurements can change after a
  // layout effect. ResizeObserver runs before paint; a queued rAF alone is late.
  useLayoutEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (!content || !scroller) return;
    const observer = new ResizeObserver((entries) => {
      const held = readingHold();
      if (!held) return;
      const before = scroller.scrollTop;
      // Opposing row resizes can move the anchor without changing scrollHeight.
      restore(entries.some(({ target }) => target !== content && target !== scroller));
      if (Math.abs(scroller.scrollTop - before) > 1) held.stableFrames = 0;
    });
    observer.observe(content, { box: "border-box" });
    observer.observe(scroller, { box: "border-box" });
    resizeRef.current = observer;
    return () => {
      observer.disconnect();
      resizeRef.current = null;
      observedRowsRef.current.clear();
    };
  }, [contentRef, readingHold, restore, scrollRef]);

  // Opposing row resizes can leave the content's total height unchanged.
  // Observe row boxes too, and repair the anchor in this pre-paint delivery,
  // rather than scheduling a correction for the next painted frame.
  useLayoutEffect(() => {
    const observer = resizeRef.current;
    const content = contentRef.current;
    if (!observer || !content) return;
    const rows = new Set(content.querySelectorAll<HTMLElement>("[data-message-id], [data-minimap-id]"));
    for (const row of observedRowsRef.current) if (!rows.has(row)) observer.unobserve(row);
    for (const row of rows) if (!observedRowsRef.current.has(row)) observer.observe(row, { box: "border-box" });
    observedRowsRef.current = rows;
  });

  useLayoutEffect(() => () => dropHold(), [dropHold]);

  return { loadingOlder: phase === "page", pending: phase !== "idle", run, restore, isHeld, track, cancel, retry, readLatency };
}
