import type { ReviewContextLines } from "@pi-desktop/shared";

/** Profile-wide display preference, never session data or snapshot evidence. */
export const REVIEW_CONTEXT_STORAGE_KEY = "pi.desktop.reviewContextLines";
export const REVIEW_SYNTAX_STORAGE_KEY = "pi.desktop.reviewSyntaxHighlighting";

function readPreference(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function rememberPreference(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Best-effort UI persistence must not prevent changing the current view.
  }
}

export function readReviewContextLines(): ReviewContextLines {
  const value = readPreference(REVIEW_CONTEXT_STORAGE_KEY);
  return value === "1" ? 1 : value === "5" ? 5 : 3;
}

export function rememberReviewContextLines(lines: ReviewContextLines): void {
  rememberPreference(REVIEW_CONTEXT_STORAGE_KEY, String(lines));
}

export function readReviewSyntaxHighlighting(): boolean {
  return readPreference(REVIEW_SYNTAX_STORAGE_KEY) !== "false";
}

export function rememberReviewSyntaxHighlighting(enabled: boolean): void {
  rememberPreference(REVIEW_SYNTAX_STORAGE_KEY, String(enabled));
}
