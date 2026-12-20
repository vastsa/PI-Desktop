import { TRANSCRIPT_WINDOW_MIN } from "./transcript-window";

const statefulContent = [
  "textarea", "input:enabled", "select", '[contenteditable]:not([contenteditable="false"])',
  "iframe", "audio", "video", "canvas", "details[open]", '[aria-haspopup][aria-expanded="true"]',
  "[data-pi-slot]", "[data-gen-ui-url]", '[aria-busy="true"]',
].join(",");

/** The prefix React removes stays mounted when the reader can still reach it. */
export function prefixHoldsReaderState(content: HTMLElement, mounted: number) {
  // An assistant turn can contain many message IDs. Count the top-level entries
  // that React will remove, excluding the always-mounted tail and status UI.
  const rows = content.querySelectorAll(":scope > .message-row, :scope > .transcript-compaction-row");
  const count = mounted - TRANSCRIPT_WINDOW_MIN;
  if (rows.length !== mounted + 1) return true;
  const { activeElement } = content.ownerDocument;
  const selection = content.ownerDocument.getSelection();
  for (let index = 0; index < count; index++) {
    const row = rows[index];
    if (row.contains(activeElement) ||
      (selection && !selection.isCollapsed && selection.containsNode(row, true)) ||
      row.querySelector(statefulContent)) return true;
  }
  return false;
}

export type HistoryTrimInput = {
  scroller: HTMLElement;
  content: HTMLElement;
  mounted: number;
  paneVisible: boolean;
  isRunning: boolean;
  isFollowing: boolean;
  blockingOverlay: boolean;
};

/**
 * Whether the mounted history prefix above the trailing window should be
 * released back to the steady-state floor.
 *
 * A visible pane releases only after follow demonstrably reached the bottom
 * and the oldest mounted row is above the viewport. A hidden pane still pinned
 * to the newest row has no geometry to measure; it releases once the reader is
 * not holding any part of the prefix, because showing it again at the live
 * tail remounts from the floor anyway. A hidden pane parked in history keeps
 * its grown window so a reveal or eviction restores the same rows.
 */
export function shouldReleaseHistoryPrefix({
  scroller, content, mounted, paneVisible, isRunning, isFollowing, blockingOverlay,
}: HistoryTrimInput): boolean {
  if (mounted <= TRANSCRIPT_WINDOW_MIN || !isFollowing || isRunning) return false;
  if (prefixHoldsReaderState(content, mounted)) return false;
  if (!paneVisible) return true;
  if (blockingOverlay || scroller.clientHeight <= 0) return false;
  if (Math.abs(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) > 1) return false;
  const rows = content.querySelectorAll(":scope > .message-row, :scope > .transcript-compaction-row");
  return rows[mounted - TRANSCRIPT_WINDOW_MIN - 1].getBoundingClientRect().bottom <=
    scroller.getBoundingClientRect().top;
}
