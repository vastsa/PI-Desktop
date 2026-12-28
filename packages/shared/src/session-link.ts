/**
 * Session links (`pi-desktop://session/<id>`): the one way a conversation is
 * referenced from another one.
 *
 * The link is plain text the user pastes into a Composer draft (or copies from
 * the session row), so referencing a conversation adds no new Composer trigger
 * symbol: `@` stays files and `/` stays commands (see `composer-trigger.ts`).
 * Electron main turns the tokens it finds in a prompt into bounded session
 * references before the turn is dispatched; the renderer only formats and
 * recognizes them.
 */

/** Custom scheme reserved for PI-Desktop links (deep link registration is A). */
export const SESSION_LINK_SCHEME = "pi-desktop";
/** Path segment that marks a session link. */
export const SESSION_LINK_HOST = "session";
/** References one message may carry; the rest stay plain text in the draft. */
export const MAX_SESSION_LINKS_PER_MESSAGE = 4;
/** Session ids are UUIDs; remote ids use `remote:` and never match. */
const SESSION_LINK_ID = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * The id must end the token: a trailing `:` or `/` means this is a remote id
 * (`remote:…`) or a deeper path, so nothing is referenced at all.
 */
const SESSION_LINK_PATTERN =
  /pi-desktop:\/\/session\/([A-Za-z0-9_-]{1,64})(?![A-Za-z0-9_:/-])/g;

/** The link a session row copies and a Composer draft accepts. */
export function formatSessionLink(sessionId: string): string {
  return `${SESSION_LINK_SCHEME}://${SESSION_LINK_HOST}/${sessionId}`;
}

/**
 * Every distinct session a draft references, in first-mention order. A trailing
 * `)` or `.` a sentence added is not part of the id: the id character class
 * already stops at those.
 */
export function parseSessionLinks(text: string): string[] {
  if (!text?.includes(`${SESSION_LINK_SCHEME}://`)) return [];
  const found: string[] = [];
  for (const match of text.matchAll(SESSION_LINK_PATTERN)) {
    const id = match[1];
    if (!SESSION_LINK_ID.test(id)) continue;
    if (found.includes(id)) continue;
    found.push(id);
    if (found.length >= MAX_SESSION_LINKS_PER_MESSAGE) break;
  }
  return found;
}

/** Strip CommonMark backtick code spans by matching exact backtick run lengths. */
function stripInlineCodeSpans(text: string): string {
  if (!text.includes("`")) return text;
  let result = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      result += text[i++];
      continue;
    }
    let runEnd = i;
    while (runEnd < text.length && text[runEnd] === "`") runEnd++;
    const runLen = runEnd - i;
    let j = runEnd;
    let matchedEnd = -1;
    while (j < text.length) {
      if (text[j] !== "`") {
        j++;
        continue;
      }
      let closeEnd = j;
      while (closeEnd < text.length && text[closeEnd] === "`") closeEnd++;
      if (closeEnd - j === runLen) {
        matchedEnd = closeEnd;
        break;
      }
      j = closeEnd;
    }
    if (matchedEnd !== -1) {
      result += " ";
      i = matchedEnd;
    } else {
      result += text.slice(i, runEnd);
      i = runEnd;
    }
  }
  return result;
}

/** Only explicit prose links or a standalone conversation UUID can cross projects. */
export function explicitSessionTargets(content: string): string[] {
  const text = content.trim();
  if (text.startsWith("/")) return [];
  const bare = /^(?:(?:读取|查看|引用|请读取|read|open)\s*)?(?:(?:会话|对话|session)\s*(?:id)?\s*[:：]?\s*)?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})[。.]?$/i.exec(text);
  if (bare) return [bare[1].toLowerCase()];
  if (!text.includes(SESSION_LINK_SCHEME + "://")) return [];

  // Resume prose only after a matching fence. An unfinished example stays excluded.
  let fence = "";
  const prose = text.split(/\r\n?|\n/).filter(line => {
    const marker = /^[ \t]*(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      return false;
    }
    if (marker && !(marker[1].startsWith("\x60") && marker[2].includes("\x60"))) {
      fence = marker[1];
      return false;
    }
    return !/^[ \t]*>/.test(line);
  });
  return parseSessionLinks(stripInlineCodeSpans(prose.join("\n")));
}

/** Whether one token is a session link, used by renderer mention parsing. */
export function isSessionLinkToken(token: string): boolean {
  return parseSessionLinks(token).length > 0;
}

/** The session id when the whole token is one session link, otherwise null. */
export function parseSessionLinkToken(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(`${SESSION_LINK_SCHEME}://${SESSION_LINK_HOST}/`)) return null;
  const ids = parseSessionLinks(trimmed);
  return ids.length === 1 && trimmed.endsWith(ids[0]) ? ids[0] : null;
}

/** Every session link in `text` with the span it occupies, in text order. */
export function sessionLinkSpans(
  text: string,
): Array<{ id: string; start: number; end: number }> {
  if (!text?.includes(`${SESSION_LINK_SCHEME}://`)) return [];
  const spans: Array<{ id: string; start: number; end: number }> = [];
  for (const match of text.matchAll(SESSION_LINK_PATTERN)) {
    const id = match[1];
    if (!SESSION_LINK_ID.test(id) || match.index === undefined) continue;
    spans.push({ id, start: match.index, end: match.index + match[0].length });
  }
  return spans;
}
