/**
 * A Browser element the user picked and sent to the Composer (#2393).
 *
 * Main relays it to the main window over `IPC.event.composerBrowserElement`;
 * the Composer stores `markup` as a pasted HTML file in the session scratch
 * and inserts `note` after the file card.
 */
export type BrowserElementAttachment = {
  sessionId: string;
  /** Context header comment followed by the sanitized element markup. */
  markup: string;
  /** The user's note, trimmed; empty when none was written. */
  note: string;
};

export const MAX_BROWSER_ELEMENT_NOTE_CHARS = 4_000;
/** 100,000 characters of markup plus room for the context header. */
export const MAX_BROWSER_ELEMENT_MARKUP_CHARS = 120_000;

const SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/;

export function parseBrowserElementAttachment(value: unknown): BrowserElementAttachment | undefined {
  if (!value || typeof value !== "object") return;
  const { sessionId, markup, note } = value as Record<string, unknown>;
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return;
  if (typeof markup !== "string" || !markup || markup.length > MAX_BROWSER_ELEMENT_MARKUP_CHARS) return;
  if (typeof note !== "string" || note.length > MAX_BROWSER_ELEMENT_NOTE_CHARS) return;
  return { sessionId, markup, note };
}

/**
 * `2026-12-01_18-36-20_<label>.html` in local time, the name the issue asked
 * for (`@date_time_界面选择.html`) without characters Windows rejects.
 */
export function browserElementFileName(label: string, at: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
  return `${date}_${time}_${label}.html`;
}
