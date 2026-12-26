/**
 * How many rendered frames an upward wheel may wait for its scroll event: the
 * 200 ms gesture window at 60 Hz. Frames rather than milliseconds, because a
 * blocked main thread delays the scroll event and the frames alike.
 */
export const UPWARD_WHEEL_INTENT_FRAMES = 12;

export type UpwardWheelInput = Pick<
  WheelEvent,
  "ctrlKey" | "shiftKey" | "deltaX" | "deltaY" | "defaultPrevented"
>;

/** Whether this wheel can move a scroller at `scrollTop` upward. */
export function isUpwardWheel(event: UpwardWheelInput, scrollTop: number): boolean {
  return (
    !event.defaultPrevented &&
    !event.ctrlKey &&
    !event.shiftKey &&
    event.deltaY < 0 &&
    Math.abs(event.deltaY) >= Math.abs(event.deltaX) &&
    scrollTop > 0
  );
}

export type UpwardWheelIntent = {
  /** Record owned input; anything but an upward wheel retires the intent. */
  note: (event: Event, scrollTop: number) => void;
  /** Claim an upward movement for the pending wheel, at most once. */
  consume: (previousScrollTop: number, scrollTop: number) => boolean;
  clear: () => void;
};

/**
 * Remembers that the reader wheeled up until the resulting movement arrives
 * (#3132). A timestamp alone misreads a scroll event delivered late by a busy
 * main thread as a layout clamp, and follow then undoes the reader's movement.
 */
export function createUpwardWheelIntent(
  requestFrame: (callback: () => void) => number,
  cancelFrame: (handle: number) => void,
): UpwardWheelIntent {
  let framesLeft = 0;
  let frame = 0;
  const clear = () => {
    if (framesLeft > 0) cancelFrame(frame);
    framesLeft = 0;
  };
  const tick = () => {
    framesLeft -= 1;
    if (framesLeft > 0) frame = requestFrame(tick);
  };
  return {
    note(event, scrollTop) {
      clear();
      if (event.type !== "wheel" || !isUpwardWheel(event as WheelEvent, scrollTop)) return;
      framesLeft = UPWARD_WHEEL_INTENT_FRAMES;
      frame = requestFrame(tick);
    },
    consume(previousScrollTop, scrollTop) {
      if (framesLeft === 0 || scrollTop >= previousScrollTop) return false;
      clear();
      return true;
    },
    clear,
  };
}
