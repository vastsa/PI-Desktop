import { useLayoutEffect, useRef, useState } from "react";

const DEFAULT_BLOCK_SIZE = 24;
const DEFAULT_MERGE_WINDOW_MS = 100;

type ExcerptStream = {
  text: string;
  end: number;
  pending: string;
  timer?: number;
};

function formatExcerpt(text: string, truncated: boolean): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line && (truncated ? `…${line}` : line);
}

export function settledThinkingExcerpt(text: string, blockSize = DEFAULT_BLOCK_SIZE): string {
  const trimmed = text.trimEnd();
  // Each Unicode code point occupies at most two UTF-16 code units.
  const tail = Array.from(trimmed.slice(-2 * blockSize)).slice(-blockSize).join("");
  return formatExcerpt(tail, trimmed.length > tail.length);
}

/** Consume complete blocks from cumulative reasoning snapshots. */
export function useThinkingExcerpt(
  text: string,
  active: boolean,
  blockSize: 12 | 24 | 40 = DEFAULT_BLOCK_SIZE,
  mergeWindowMs: 0 | 100 | 300 = DEFAULT_MERGE_WINDOW_MS,
) {
  const streamRef = useRef<ExcerptStream>(null);
  const [commit, setCommit] = useState<{ text: string } | null>(null);

  useLayoutEffect(() => {
    setCommit(null);
    if (!active) return;
    const stream: ExcerptStream = { text: "", end: 0, pending: "" };
    streamRef.current = stream;
    return () => {
      window.clearTimeout(stream.timer);
      streamRef.current = null;
    };
  }, [active, blockSize, mergeWindowMs]);

  useLayoutEffect(() => {
    const stream = streamRef.current;
    if (!stream) return;
    // Replacements (for example, a retry) start a new buffer on the same row.
    if (!text.startsWith(stream.text)) {
      window.clearTimeout(stream.timer);
      stream.timer = undefined;
      stream.end = 0;
      setCommit(null);
    }
    stream.text = text;
    const previousEnd = stream.end;
    let offset = previousEnd;
    let count = 0;
    let start = previousEnd;
    for (const character of text.slice(previousEnd)) {
      offset += character.length;
      count += 1;
      if (count === blockSize) {
        start = stream.end;
        stream.end = offset;
        count = 0;
      }
    }
    if (stream.end === previousEnd) return;
    stream.pending = formatExcerpt(text.slice(start, stream.end), start > 0);
    // Keep the first block's deadline; later arrivals only replace the value.
    if (stream.timer !== undefined) return;
    const flush = () => {
      stream.timer = undefined;
      setCommit({ text: stream.pending });
    };
    if (mergeWindowMs > 0) stream.timer = window.setTimeout(flush, mergeWindowMs);
    else flush();
  }, [text, active, blockSize, mergeWindowMs]);

  return commit;
}
