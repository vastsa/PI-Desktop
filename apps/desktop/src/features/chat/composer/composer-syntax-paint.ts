import { useLayoutEffect, type RefObject } from "react";

/**
 * Paint-only syntax highlights over the composer's contenteditable, via the CSS
 * Custom Highlight API: the editable's DOM buffer, undo history, chips and IME
 * behavior are untouched; only glyph colors change. Typed references stay
 * literal — accepting a reference still goes through the native chip path.
 */

export type ComposerSyntaxKind = "task" | "mention" | "link" | "code";

interface SyntaxRange {
  start: number;
  end: number;
  kind: ComposerSyntaxKind;
}

const KINDS: readonly ComposerSyntaxKind[] = ["task", "mention", "link", "code"];

const LINK_PATTERN = /\bhttps?:\/\/[^\s<>"]+/gi;
// `@"path with spaces"` / `@'path'` as produced by formatFileInsert, plus the
// open-quote directory form `@"dir/` the completer leaves while it is typing.
const QUOTED_MENTION_PATTERN = /(^|[\s(])@(?:"([^"\n]*)"?|'([^'\n]*)'?)/gu;
const MENTION_PATTERN = /(^|[\s(])@[\w./\\-]{2,}/gu;
const CODE_PATTERN = /`[^`\n]+`/g;

/**
 * Typed-syntax ranges in the draft string. `chipChars` are draft indices that
 * belong to native chips (one private-use character each) — never painted, so a
 * chip's glyph never doubles as painted text.
 */
export function typedSyntaxRanges(value: string, chipChars: ReadonlySet<number>): SyntaxRange[] {
  const ranges: SyntaxRange[] = [];
  const isFree = (start: number, end: number): boolean => {
    for (let i = start; i < end; i++) {
      if (chipChars.has(i)) return false;
    }
    return true;
  };
  const push = (start: number, end: number, kind: ComposerSyntaxKind) => {
    if (isFree(start, end)) ranges.push({ start, end, kind });
  };

  // A typed `/plan` or `/goal` that has not become the leading task chip yet.
  const typedTask = /^\/(plan|goal)(?=$|\s)/.exec(value);
  if (typedTask) push(0, typedTask[0].length, "task");

  // Inline code first: a mention or link inside `backticks` is literal text, so
  // those ranges are dropped rather than painted over the code span.
  const codeRanges: SyntaxRange[] = [];
  for (const match of value.matchAll(CODE_PATTERN)) {
    const start = match.index;
    const end = start + match[0].length;
    if (isFree(start, end)) {
      codeRanges.push({ start, end, kind: "code" });
      ranges.push({ start, end, kind: "code" });
    }
  }
  const insideCode = (start: number, end: number): boolean =>
    codeRanges.some((code) => start < code.end && end > code.start);

  for (const match of value.matchAll(QUOTED_MENTION_PATTERN)) {
    const start = match.index + match[1]!.length;
    const end = match.index + match[0].length;
    if (!insideCode(start, end)) push(start, end, "mention");
  }
  for (const match of value.matchAll(MENTION_PATTERN)) {
    const start = match.index + match[1]!.length;
    const end = match.index + match[0].length;
    if (!insideCode(start, end)) push(start, end, "mention");
  }
  for (const match of value.matchAll(LINK_PATTERN)) {
    const start = match.index;
    const end = start + match[0].length;
    if (!insideCode(start, end)) push(start, end, "link");
  }
  return ranges.sort((a, b) => a.start - b.start);
}

function isChipElement(node: Node): boolean {
  return node.nodeType === Node.ELEMENT_NODE &&
    (node as HTMLElement).classList.contains("composer-chip");
}

function isTailPlaceholder(node: Node): boolean {
  return node.nodeType === Node.ELEMENT_NODE &&
    (node as HTMLElement).tagName === "BR" &&
    (node as HTMLElement).hasAttribute("data-composer-tail");
}

/** Map draft-string ranges onto DOM ranges inside the editable and register them. */
export function paintComposerSyntax(
  editor: HTMLElement,
  ranges: readonly SyntaxRange[],
): void {
  if (typeof CSS === "undefined" || typeof CSS.highlights === "undefined") return;

  for (const kind of KINDS) CSS.highlights.delete(`composer-${kind}`);
  if (ranges.length === 0) return;

  const highlights = new Map<ComposerSyntaxKind, Highlight>();
  let cursor = 0;

  const visit = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (isTailPlaceholder(child)) continue;
      if (isChipElement(child)) {
        cursor += 1;
        continue;
      }
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.nodeValue ?? "";
        const start = cursor;
        const end = start + text.length;
        for (const range of ranges) {
          if (range.end <= start || range.start >= end) continue;
          const from = Math.max(0, range.start - start);
          const to = Math.min(text.length, range.end - start);
          const domRange = document.createRange();
          domRange.setStart(child, from);
          domRange.setEnd(child, to);
          let highlight = highlights.get(range.kind);
          if (!highlight) {
            highlight = new Highlight();
            highlights.set(range.kind, highlight);
          }
          highlight.add(domRange);
        }
        cursor = end;
        continue;
      }
      if (child.nodeType === Node.ELEMENT_NODE) {
        if ((child as HTMLElement).tagName === "BR") {
          cursor += 1;
          continue;
        }
        visit(child);
      }
    }
  };
  visit(editor);

  for (const [kind, highlight] of highlights) {
    CSS.highlights.set(`composer-${kind}`, highlight);
  }
}

/** Draft indices held by native chips (each chip is one private-use character). */
export function chipCharacterIndices(value: string, tokens: readonly string[]): Set<number> {
  const chars = new Set<number>();
  for (const token of tokens) {
    if (!token) continue;
    const index = value.indexOf(token);
    if (index !== -1 && isChipTokenCodePoint(value.codePointAt(index))) chars.add(index);
  }
  return chars;
}

function isChipTokenCodePoint(code: number | undefined): boolean {
  if (code === undefined) return false;
  // Mirrors editor.ts CHIP_TOKEN_BASE..CHIP_TOKEN_END private-use block.
  return code >= 0xe000 && code <= 0xf8ff;
}

export function useComposerSyntaxPaint(
  value: string,
  editorRef: RefObject<HTMLElement | null>,
  chipTokens: readonly string[],
): void {
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    paintComposerSyntax(editor, typedSyntaxRanges(value, chipCharacterIndices(value, chipTokens)));
    return () => {
      if (typeof CSS !== "undefined" && typeof CSS.highlights !== "undefined") {
        for (const kind of KINDS) CSS.highlights.delete(`composer-${kind}`);
      }
    };
  }, [value, editorRef, chipTokens]);
}
