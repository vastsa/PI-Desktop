/**
 * Restore Windows path backslashes that CommonMark unescapes before ASCII
 * punctuation (for example `\.pi-desktop`, `\.git`, `\_dir`, `\-tmp`) in
 * Markdown link destinations, image destinations, and prose text nodes.
 *
 * CommonMark only removes `\` immediately preceding ASCII punctuation, so
 * `\Users` keeps its backslash while `\.pi-desktop` becomes `.pi-desktop`.
 * When `node.position` and the raw Markdown source are available, we recover
 * the original unescaped path token before link normalization and encoding.
 */

import { CHAT_LINK_SCAN_LIMITS, isTerminalFileToken } from "./chat-link-scanner.ts";

export type MarkdownSourcePosition = {
  start?: { offset?: number };
  end?: { offset?: number };
};

export type MarkdownDestinationNode = {
  type: string;
  url?: string;
  children?: Array<{ position?: MarkdownSourcePosition }>;
  position?: MarkdownSourcePosition;
};

export type MarkdownTextNode = {
  type: string;
  value?: string;
  position?: MarkdownSourcePosition;
};

export type MarkdownFileLike = {
  value?: unknown;
};

const COMMONMARK_ASCII_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const DRIVE_ROOT_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const UNC_PREFIX_RE = /^\\\\[^\\/\s]/;
const DRIVE_LEFT_BOUNDARY_RE = /[\p{L}\p{N}_/\\]/u;
const UNC_HOST_CHAR_RE = /^[\p{L}\p{N}._-]$/u;
const HARD_PATH_STOP_RE = /^[\r\n"'<>`()[\]{},;!?，。！？；：]$/;

export function markdownSourceOf(file?: MarkdownFileLike | null): string | undefined {
  return typeof file?.value === "string" ? file.value : undefined;
}

function unescapeCommonMark(value: string): string {
  return value.replace(COMMONMARK_ASCII_ESCAPE_RE, "$1");
}

function windowsPathFromSource(raw: string): string | undefined {
  const prefix = UNC_PREFIX_RE.test(raw) ? 2 : 0;
  if (!prefix && !DRIVE_ROOT_PREFIX_RE.test(raw)) return undefined;
  return raw.slice(0, prefix) + raw.slice(prefix).replaceAll("\\\\", "\\");
}

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

/** Find matching `]` for `[` at `openIndex`, skipping `\` escapes and backtick spans. */
function findClosingBracket(source: string, openIndex: number, limit: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < limit) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < limit && source[i + tickLen] === "`") {
        tickLen += 1;
      }
      let j = i + tickLen;
      let closed = false;
      while (j < limit) {
        if (source[j] === "`") {
          let runLen = 1;
          while (j + runLen < limit && source[j + runLen] === "`") {
            runLen += 1;
          }
          if (runLen === tickLen) {
            i = j + runLen;
            closed = true;
            break;
          }
          j += runLen;
          continue;
        }
        j += 1;
      }
      if (!closed) {
        i += tickLen;
      }
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function extractDestinationToken(source: string, start: number, limit: number): string | null {
  let i = start;
  while (i < limit && isAsciiWhitespace(source[i])) {
    i += 1;
  }
  if (i >= limit) return null;

  if (source[i] === "<") {
    const contentStart = i + 1;
    let j = contentStart;
    while (j < limit) {
      const ch = source[j];
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "<" || ch === "\r" || ch === "\n") {
        return null;
      }
      if (ch === ">") {
        return j > contentStart ? source.slice(contentStart, j) : null;
      }
      j += 1;
    }
    return null;
  }

  const contentStart = i;
  let parenDepth = 0;
  let j = i;
  while (j < limit) {
    const ch = source[j];
    if (ch === "\\" && j + 1 < limit) {
      j += 2;
      continue;
    }
    if (isAsciiWhitespace(ch)) {
      break;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth === 0) break;
      parenDepth -= 1;
    }
    j += 1;
  }
  return j > contentStart ? source.slice(contentStart, j) : null;
}

function findDestinationRange(
  node: MarkdownDestinationNode,
  source: string,
  start: number,
  end: number,
): { start: number; limit: number } | null {
  if (node.type === "link") {
    if (source[start] !== "[" || source[end - 1] !== ")") return null;
    const lastChildEnd = node.children?.[node.children.length - 1]?.position?.end?.offset;
    if (
      typeof lastChildEnd === "number" &&
      lastChildEnd > start &&
      lastChildEnd + 1 < end &&
      source[lastChildEnd] === "]" &&
      source[lastChildEnd + 1] === "("
    ) {
      return { start: lastChildEnd + 2, limit: end - 1 };
    }
    const close = findClosingBracket(source, start, end);
    if (close < 0 || close + 1 >= end || source[close + 1] !== "(") return null;
    return { start: close + 2, limit: end - 1 };
  }

  if (node.type === "image") {
    if (source[start] !== "!" || source[start + 1] !== "[" || source[end - 1] !== ")") {
      return null;
    }
    const close = findClosingBracket(source, start + 1, end);
    if (close < 0 || close + 1 >= end || source[close + 1] !== "(") return null;
    return { start: close + 2, limit: end - 1 };
  }

  if (node.type === "definition") {
    let open = start;
    while (open < end && (source[open] === " " || source[open] === "\t")) {
      open += 1;
    }
    if (open >= end || source[open] !== "[") return null;
    const close = findClosingBracket(source, open, end);
    if (close < 0 || close + 1 >= end || source[close + 1] !== ":") return null;
    return { start: close + 2, limit: end };
  }

  return null;
}

/**
 * Recover the original Windows destination from raw Markdown source when
 * `remark-parse` stripped `\` before ASCII punctuation inside `node.url`.
 */
export function restoreWindowsMarkdownDestination(
  node: MarkdownDestinationNode,
  source?: string,
): string | undefined {
  const url = node.url;
  if (!source || typeof url !== "string" || !/^(?:[A-Za-z]:|\\)/.test(url)) return url;

  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    start < 0 ||
    end > source.length ||
    end <= start
  ) {
    return url;
  }

  const range = findDestinationRange(node, source, start, end);
  if (!range || range.start >= range.limit) return url;

  const raw = extractDestinationToken(source, range.start, range.limit);
  if (!raw || raw === url || !raw.includes("\\")) return url;
  if (unescapeCommonMark(raw) !== url) return url;
  return windowsPathFromSource(raw) ?? url;
}

function isDriveRootAt(line: string, index: number): boolean {
  if (index + 3 >= line.length) return false;
  const drive = line.charCodeAt(index);
  const isAlpha = (drive >= 65 && drive <= 90) || (drive >= 97 && drive <= 122);
  if (!isAlpha || line[index + 1] !== ":" || !/[\\/]/.test(line[index + 2])) return false;
  return index === 0 || !DRIVE_LEFT_BOUNDARY_RE.test(line[index - 1]);
}

function isUncRootAt(line: string, index: number): boolean {
  if (index + 2 >= line.length) return false;
  if (line[index] !== "\\" || line[index + 1] !== "\\") return false;
  if (index > 0 && line[index - 1] === "\\") return false;
  return UNC_HOST_CHAR_RE.test(line[index + 2]);
}

function restoreLineWindowsPaths(valueLine: string, rawLine: string): string {
  if (rawLine === valueLine || !rawLine.includes("\\")) return valueLine;

  let out = "";
  let rawFrom = 0;
  let searchFrom = 0;
  let changed = false;
  let i = 0;

  while (i < rawLine.length) {
    const driveStart = isDriveRootAt(rawLine, i);
    const uncStart = !driveStart && isUncRootAt(rawLine, i);
    if (!driveStart && !uncStart) {
      i += 1;
      continue;
    }

    const start = i;
    const limit = Math.min(rawLine.length, start + CHAT_LINK_SCAN_LIMITS.maxFileCandidateCodeUnits);
    let j = uncStart ? start + 2 : start + 3;
    let lastTokenEnd = j;
    let tokenStart = start;
    let inSpaceGap = false;
    let hasInnerSlash = false;

    while (j < limit) {
      const ch = rawLine[j];
      if (HARD_PATH_STOP_RE.test(ch)) {
        break;
      }
      if (ch === " " || ch === "\t") {
        if (isTerminalFileToken(rawLine.slice(tokenStart, j))) break;
        inSpaceGap = true;
        j += 1;
        tokenStart = j;
        continue;
      }
      if (inSpaceGap && (isDriveRootAt(rawLine, j) || isUncRootAt(rawLine, j))) {
        break;
      }
      if (ch === "\\") {
        // A backslash immediately preceded by whitespace opens a Markdown
        // escape in prose (e.g. `C:\a\b.md \*bold\*`), not a path segment.
        if (rawLine[j - 1] === " " || rawLine[j - 1] === "\t") {
          break;
        }
        inSpaceGap = false;
        hasInnerSlash = true;
        j += 1;
        lastTokenEnd = j;
        continue;
      }
      if (!inSpaceGap) {
        lastTokenEnd = j + 1;
      }
      j += 1;
    }

    if (lastTokenEnd > start && (!uncStart || hasInnerSlash)) {
      const candidate = rawLine.slice(start, lastTokenEnd);
      const unescaped = unescapeCommonMark(candidate);
      const prefix = unescapeCommonMark(rawLine.slice(rawFrom, start));
      const matchIndex = valueLine.startsWith(prefix, searchFrom)
        ? searchFrom + prefix.length
        : valueLine.indexOf(unescaped, searchFrom);
      if (matchIndex < 0 || !valueLine.startsWith(unescaped, matchIndex)) break;
      const restored = windowsPathFromSource(candidate) ?? unescaped;
      out += valueLine.slice(searchFrom, matchIndex) + restored;
      rawFrom = lastTokenEnd;
      searchFrom = matchIndex + unescaped.length;
      if (restored !== unescaped) changed = true;
    }

    i = Math.max(lastTokenEnd, start + 1);
  }

  return changed ? out + valueLine.slice(searchFrom) : valueLine;
}

/**
 * Restore Windows path backslashes inside an mdast `text` node when raw source
 * positions are available, leaving surrounding Markdown escapes intact.
 */
export function restoreWindowsPathsInText(
  node: MarkdownTextNode,
  source?: string,
): string {
  const value = typeof node.value === "string" ? node.value : "";
  if (!source || typeof node.value !== "string" || !value) return value;

  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    start < 0 ||
    end > source.length ||
    end <= start
  ) {
    return value;
  }

  const rawSlice = source.slice(start, end);
  if (!rawSlice.includes("\\") || rawSlice === value) return value;

  const valueLines = value.split("\n");
  const rawLines = rawSlice.replace(/\r\n?/g, "\n").split("\n");
  if (valueLines.length !== rawLines.length) return value;

  let changed = false;
  const nextLines = valueLines.map((valueLine, index) => {
    const restored = restoreLineWindowsPaths(valueLine, rawLines[index]);
    if (restored !== valueLine) changed = true;
    return restored;
  });

  return changed ? nextLines.join("\n") : value;
}
