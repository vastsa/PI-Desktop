import { useEffectEvent, useLayoutEffect, type RefObject } from "react";
import { isBlockingOverlayActive } from "../../../../lib/blocking-overlay";
import { TRANSCRIPT_WINDOW_MIN } from "../../../../lib/transcript-window";

const statefulContent = [
  "textarea", "input:enabled", "select", '[contenteditable]:not([contenteditable="false"])',
  "iframe", "audio", "video", "canvas", "details[open]", '[aria-haspopup][aria-expanded="true"]',
  "[data-pi-slot]", "[data-gen-ui-url]", '[aria-busy="true"]',
].join(",");

function canReleasePrefix(scroller: HTMLElement, content: HTMLElement, mounted: number) {
  // An assistant turn can contain many message IDs. Count the top-level entries
  // that React will remove, excluding the always-mounted tail and status UI.
  const rows = content.querySelectorAll(":scope > .message-row, :scope > .transcript-compaction-row");
  const count = mounted - TRANSCRIPT_WINDOW_MIN;
  if (rows.length !== mounted + 1 ||
    rows[count - 1].getBoundingClientRect().bottom > scroller.getBoundingClientRect().top) return false;
  const { activeElement } = content.ownerDocument;
  const selection = content.ownerDocument.getSelection();
  for (let index = 0; index < count; index++) {
    const row = rows[index];
    if (row.contains(activeElement) ||
      (selection && !selection.isCollapsed && selection.containsNode(row, true)) ||
      row.querySelector(statefulContent)) return false;
  }
  return true;
}

/** Retire expanded DOM only after follow has actually reached the newest row. */
export function useFollowedHistoryTrim({ scrollRef, contentRef, mounted, enabled, isFollowing, setWindowSize }: {
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  mounted: number;
  enabled: boolean;
  isFollowing: () => boolean;
  setWindowSize: (size: number) => void;
}) {
  const check = useEffectEvent(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content || !isFollowing() || isBlockingOverlayActive() || scroller.clientHeight <= 0) return;
    if (Math.abs(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) > 1) return;
    if (canReleasePrefix(scroller, content, mounted)) setWindowSize(TRANSCRIPT_WINDOW_MIN);
  });

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!enabled || mounted <= TRANSCRIPT_WINDOW_MIN || !scroller) return;
    // Follow can become true before the native animation finishes. Scrollend
    // owns that path. Also cover an instant return with no native movement.
    let frame = 0;
    const schedule = (event?: Event) => {
      if (event && event.target !== scroller) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(check); });
    };
    schedule();
    scroller.addEventListener("scrollend", schedule);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scrollend", schedule);
    };
  }, [enabled, mounted, scrollRef]);
}
