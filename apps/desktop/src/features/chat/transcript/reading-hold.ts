import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/** The reader's keyboard focus and text selection at one moment. */
export interface ReadingPosition {
  active: Element | null;
  selection: Selection | null;
}

function currentReadingPosition(): ReadingPosition {
  return { active: document.activeElement, selection: window.getSelection() };
}

/**
 * Whether a reader is still inside this level.
 *
 * Keyboard focus anywhere in the level - including the title of a row nested
 * under it - and an active text selection both count: an automatic close must
 * never hide content the reader is using.
 */
export function ownsReadingPosition(
  level: HTMLElement | null,
  position: ReadingPosition = currentReadingPosition(),
): boolean {
  if (!level) return false;
  const { active, selection } = position;
  if (active && level.contains(active)) return true;
  return Boolean(selection && !selection.isCollapsed && (
    level.contains(selection.anchorNode) || level.contains(selection.focusNode)
  ));
}

/*
 * One listener set for every disclosure in the transcript. The reading position
 * is read once per event and each level only checks its own DOM against it, so
 * a focus or selection change costs a handful of `contains` checks instead of
 * one listener pair per row, and a level can never miss the event that releases
 * its hold because its effect had not run yet.
 */
type ReadingSync = (position: ReadingPosition) => void;
const readingSyncs = new Set<ReadingSync>();
let readingHubInstalled = false;
function installReadingHub() {
  if (readingHubInstalled || typeof document === "undefined") return;
  readingHubInstalled = true;
  const syncAll = () => {
    if (readingSyncs.size === 0) return;
    const position = currentReadingPosition();
    for (const sync of [...readingSyncs]) sync(position);
  };
  document.addEventListener("focusin", syncAll);
  document.addEventListener("selectionchange", syncAll);
  window.addEventListener("pointerup", syncAll);
}

/**
 * Reading protection for one disclosure level.
 *
 * The hold is transient state, never a disclosure choice. It is derived from
 * the DOM: focus or a selection inside the level defers an automatic close, and
 * leaving the level hands control straight back to the automatic default.
 */
export function useReadingHold(bodyRef: RefObject<HTMLElement | null>) {
  const [reading, setReading] = useState(false);
  /*
   * React keeps every dispatched update queued on the hook until the component
   * renders again - including one whose value matches the current state. Rows
   * in a hidden pane or a settled turn may not render again for hours while the
   * hub syncs them on every keystroke, so only a real change may dispatch.
   */
  const readingRef = useRef(false);
  const applyReading = useCallback((next: boolean) => {
    if (readingRef.current === next) return;
    readingRef.current = next;
    setReading(next);
  }, []);

  const ownsReading = useCallback(() => ownsReadingPosition(bodyRef.current), [bodyRef]);
  const syncReading = useCallback(
    (position?: ReadingPosition) => applyReading(ownsReadingPosition(bodyRef.current, position)),
    [applyReading, bodyRef],
  );
  // Direct interaction re-reads the DOM itself: it can arrive before the
  // effect below has registered this level with the hub.
  const claimReading = useCallback(() => {
    installReadingHub();
    syncReading();
  }, [syncReading]);
  /*
   * Completion found the reader inside the level without a DOM event. The
   * caller runs this during a render that saw `reading === false`, so the
   * update is never a no-op. It must not be gated on the last dispatched
   * value: React can discard that render (a deferred transcript projection is
   * interruptible) and replay it, and the replay still has to take the hold.
   */
  const holdReading = useCallback(() => {
    readingRef.current = true;
    setReading(true);
  }, []);

  useEffect(() => {
    installReadingHub();
    readingSyncs.add(syncReading);
    return () => {
      readingSyncs.delete(syncReading);
    };
  }, [syncReading]);

  return { reading, ownsReading, claimReading, holdReading };
}
