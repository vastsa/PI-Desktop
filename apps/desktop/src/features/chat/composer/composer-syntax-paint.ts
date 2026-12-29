import { readEditorValue } from "./editor";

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

export function clearComposerSyntax(): void {
  if (typeof CSS === "undefined" || typeof CSS.highlights === "undefined") return;
  for (const kind of KINDS) CSS.highlights.delete(`composer-${kind}`);
}

/** Use the editor's draft offsets so native line breaks and all chips agree. */
export function paintComposerSyntax(editor: HTMLElement): void {
  if (typeof CSS === "undefined" || typeof CSS.highlights === "undefined") return;
  clearComposerSyntax();

  const textNodes: { node: Text; start: number; length: number }[] = [];
  const chipChars = new Set<number>();
  const value = readEditorValue(editor, (node, start, length) => {
    if (node.nodeType === Node.TEXT_NODE) textNodes.push({ node: node as Text, start, length });
    else chipChars.add(start);
  });
  const ranges = typedSyntaxRanges(value, chipChars);
  if (!ranges.length) return;

  const highlights = new Map<ComposerSyntaxKind, Highlight>();
  for (const { node, start, length } of textNodes) {
    for (const range of ranges) {
      if (range.end <= start || range.start >= start + length) continue;
      const domRange = editor.ownerDocument.createRange();
      domRange.setStart(node, Math.max(0, range.start - start));
      domRange.setEnd(node, Math.min(length, range.end - start));
      let highlight = highlights.get(range.kind);
      if (!highlight) {
        highlight = new Highlight();
        highlights.set(range.kind, highlight);
      }
      highlight.add(domRange);
    }
  }

  for (const [kind, highlight] of highlights) {
    CSS.highlights.set(`composer-${kind}`, highlight);
  }
}
