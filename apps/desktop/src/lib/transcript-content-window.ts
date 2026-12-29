/** Fences and tables can own lazy layout, plugin state, or portalled previews. */
export function hasStatefulTranscriptContent(source: string): boolean {
  return /`{3,}|~{3,}/.test(source) ||
    /^[ \t]*\|?[ \t]*:?-+:?[ \t]*\|[ \t:|-]*$/m.test(source);
}

/** Screens of buffer, beyond each viewport edge, inside which released content returns. */
export const TRANSCRIPT_CONTENT_ENTER_SCREENS = 3;
/** Screens of buffer, beyond each viewport edge, inside which mounted content stays. */
export const TRANSCRIPT_CONTENT_EXIT_SCREENS = 5;

export interface TranscriptContentState {
  /**
   * Whether the content, bounded by its transcript row, lies inside the
   * buffer for its current state: the exit buffer while mounted, the entry
   * buffer while released. Null while unknown, or while the viewport has no
   * layout.
   */
  inRange: boolean | null;
  /** The content's current width, when known. */
  width: number | null;
  measuredHeight: number | null;
  measuredWidth: number | null;
  mounted: boolean;
  /** Streaming, selection, focus, or an explicit navigation target. */
  protected: boolean;
}

/**
 * Retain addressable message shells while releasing expensive offscreen content.
 * Only a complete measurement is safe to use as a placeholder, and released
 * content keeps its last placeholder until it enters the entry buffer: a width
 * change alone must not render every released shell at once.
 * Different entry/exit buffers prevent churn near a virtualization boundary.
 * This policy does not evict history data or change the pagination cursor.
 */
export function shouldMountTranscriptContent(state: TranscriptContentState): boolean {
  if (state.protected) return true;
  if (state.inRange === null) return state.mounted;
  if (state.inRange) return true;
  const { width, measuredHeight, measuredWidth } = state;
  const measured = measuredHeight !== null && Number.isFinite(measuredHeight) && measuredHeight >= 0 &&
    measuredWidth !== null && Number.isFinite(measuredWidth) && measuredWidth > 0;
  if (!measured) return true;
  if (!state.mounted) return false;
  return width === null || !Number.isFinite(width) || width <= 0 || measuredWidth !== width;
}
