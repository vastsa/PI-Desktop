/**
 * The single-line Thinking excerpt.
 *
 * The excerpt is a live "what is happening right now" status, not a summary, so
 * the row spends its whole free width on the newest reasoning instead of a fixed
 * character budget that only made sense for narrow message columns. Two steps
 * make that width independent:
 *
 * 1. `tailThinkingExcerpt` keeps the newest reasoning, capped at a window no row
 *    can ever display.
 * 2. `fitThinkingExcerpt` drops leading characters until the newest text fits the
 *    width the row actually has, marking the dropped text with an ellipsis.
 */

/** Code points of trailing reasoning kept as the excerpt candidate. */
export const THINKING_EXCERPT_WINDOW = 320;

/** Width kept free so the fit never collides with the row's caret. */
export const THINKING_EXCERPT_SAFETY_PX = 6;

const ELLIPSIS = "…";

export type ThinkingExcerpt = {
  /** Newest reasoning text, whitespace collapsed. */
  text: string;
  /** Whether older reasoning was dropped before `text` starts. */
  truncated: boolean;
};

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The newest reasoning a single header row could ever display. */
export function tailThinkingExcerpt(text: string): ThinkingExcerpt {
  const collapsed = collapse(text);
  // Array.from keeps surrogate pairs (emoji) intact at the window boundary.
  const characters = Array.from(collapsed);
  if (characters.length <= THINKING_EXCERPT_WINDOW) {
    return { text: collapsed, truncated: false };
  }
  return {
    text: characters.slice(-THINKING_EXCERPT_WINDOW).join(""),
    truncated: true,
  };
}

/** Settled reasoning shows its newest text too, without any streaming motion. */
export function settledThinkingExcerpt(text: string): ThinkingExcerpt {
  return tailThinkingExcerpt(text);
}

/**
 * The longest suffix of `candidate.text` that fits `available` pixels, prefixed
 * with an ellipsis whenever text was dropped. `measure` reports the rendered
 * width of a string in the excerpt's own font.
 */
export function fitThinkingExcerpt(
  candidate: ThinkingExcerpt,
  available: number,
  measure: (text: string) => number,
  safety = 0,
): string {
  const characters = Array.from(candidate.text);
  const room = available - safety;
  const build = (count: number) => {
    const tail = characters.slice(characters.length - count).join("");
    return candidate.truncated || count < characters.length
      ? `${ELLIPSIS}${tail}`
      : tail;
  };
  if (characters.length === 0) return candidate.truncated ? ELLIPSIS : "";
  if (measure(build(characters.length)) <= room) return build(characters.length);
  // Rendered width grows with the suffix length, so the fit is a binary search
  // over how many trailing code points survive.
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (measure(build(middle)) <= room) low = middle;
    else high = middle - 1;
  }
  return low === 0 ? (measure(ELLIPSIS) <= room ? ELLIPSIS : "") : build(low);
}
