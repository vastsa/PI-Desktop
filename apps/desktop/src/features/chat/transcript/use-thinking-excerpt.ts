import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  fitThinkingExcerpt,
  tailThinkingExcerpt,
  THINKING_EXCERPT_SAFETY_PX,
  type ThinkingExcerpt,
} from "./thinking-excerpt";

/** Streaming reasoning commits at most once per merge window. */
const MERGE_WINDOW_MS = 100;

type ExcerptStream = {
  text: string;
  pending: ThinkingExcerpt | null;
  timer?: number;
};

let measuringContext: CanvasRenderingContext2D | null | undefined;

/** Canvas measurer for the excerpt's own font, or null without a 2D context. */
function excerptMeasure(element: HTMLElement): ((text: string) => number) | null {
  if (measuringContext === undefined) {
    measuringContext = document.createElement("canvas").getContext("2d");
  }
  const context = measuringContext;
  if (!context) return null;
  const style = window.getComputedStyle(element);
  // Measuring off-screen keeps the fit free of layout reads: the row renders
  // once per commit, and forcing a synchronous reflow there would tax every
  // streaming row in a long transcript.
  context.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily]
    .filter(Boolean)
    .join(" ");
  return (text) => context.measureText(text).width;
}

/**
 * The newest reasoning of the active stream.
 *
 * Deltas arrive faster than a single-line status can be read and every commit
 * costs a render plus a width fit, so the newest text is committed once per
 * merge window and whatever arrived inside that window is replaced, not queued.
 */
export function useThinkingExcerpt(
  text: string,
  active: boolean,
  mergeWindowMs = MERGE_WINDOW_MS,
): ThinkingExcerpt | null {
  const streamRef = useRef<ExcerptStream | null>(null);
  const [commit, setCommit] = useState<ThinkingExcerpt | null>(null);

  useLayoutEffect(() => {
    setCommit(null);
    if (!active) return;
    const stream: ExcerptStream = { text: "", pending: null };
    streamRef.current = stream;
    return () => {
      window.clearTimeout(stream.timer);
      streamRef.current = null;
    };
  }, [active]);

  useLayoutEffect(() => {
    const stream = streamRef.current;
    if (!stream || text === stream.text) return;
    // Replacements (for example, a retry) start a new buffer on the same row.
    if (!text.startsWith(stream.text)) {
      window.clearTimeout(stream.timer);
      stream.timer = undefined;
      setCommit(null);
    }
    stream.text = text;
    stream.pending = tailThinkingExcerpt(text);
    // Keep the first arrival's deadline; later deltas only replace the value.
    if (stream.timer !== undefined) return;
    const flush = () => {
      stream.timer = undefined;
      setCommit(stream.pending);
    };
    if (mergeWindowMs > 0) stream.timer = window.setTimeout(flush, mergeWindowMs);
    else flush();
  }, [text, active, mergeWindowMs]);

  return commit;
}

/**
 * The excerpt candidate trimmed to the width the row actually has.
 *
 * The excerpt claims the row's free width, so the element itself reports the
 * space available to it: a narrow phone-sized column and a wide message list
 * both get a full single line, and a resized column refits instead of keeping a
 * stale cut.
 */
export function useFittedThinkingExcerpt(
  candidate: ThinkingExcerpt | null,
  ref: RefObject<HTMLElement | null>,
): string {
  const [fitted, setFitted] = useState("");
  const fitRef = useRef<() => void>(() => {});
  const observerRef = useRef<ResizeObserver | null>(null);
  const fit = useCallback(() => {
    const element = ref.current;
    const measure = element ? excerptMeasure(element) : null;
    const available = element?.clientWidth ?? 0;
    if (!candidate) {
      setFitted("");
      return;
    }
    // Without a measurable width (a hidden row, no 2D context) the untrimmed
    // candidate is the honest fallback; CSS clipping still bounds it.
    setFitted(
      measure && available > 0
        ? fitThinkingExcerpt(candidate, available, measure, THINKING_EXCERPT_SAFETY_PX)
        : candidate.text,
    );
  }, [candidate, ref]);

  useLayoutEffect(() => {
    fitRef.current = fit;
  }, [fit]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    // One observer per row: the excerpt element itself can be replaced (a
    // disclosure becomes the compact status when the preference is off), so each
    // fit also re-observes whichever element the row currently renders.
    const observer = new ResizeObserver(() => fitRef.current());
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const element = ref.current;
    if (element) observerRef.current?.observe(element);
    fit();
  }, [fit, ref]);

  return fitted;
}
