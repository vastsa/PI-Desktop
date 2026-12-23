/**
 * Fixed row-1, col-1 Host Task mode chip (`/plan`, `/goal`) pure state helpers.
 *
 * Invariants:
 * 1. At most one task chip (`plan` or `goal`) exists per draft, ALWAYS anchored
 *    at index 0 (row 1, col 1).
 * 2. Activating from anywhere (bottom-left `+` menu, `/plan ` / `/goal ` inline
 *    space trigger, or slash autocomplete) prepends/replaces at index 0 while
 *    preserving the user's exact logical caret position in their text.
 * 3. Deletable via Backspace at index 1 or the chip's remove button.
 * 4. Stripped cleanly from outgoing model text on submission.
 */
import { rewriteIdeographicCommaTrigger } from "@pi-desktop/shared";
import { createFileReference, isChipTokenChar, nextChipToken } from "./editor";
import type { ComposerFileReference } from "./model";

export type ComposerTaskKind = "plan" | "goal";

export type LeadingTaskChipMatch = {
  kind: ComposerTaskKind;
  token: string;
  reference: ComposerFileReference;
  index: number;
};

export function isComposerTaskKind(value: string | null | undefined): value is ComposerTaskKind {
  return value === "plan" || value === "goal";
}

/** Locate the active `task` chip (`plan` | `goal`) in `value` + `references`. */
export function findLeadingTaskChip(
  value: string,
  references: readonly ComposerFileReference[],
): LeadingTaskChipMatch | null {
  for (const reference of references) {
    if (reference.kind !== "task" || !reference.token) continue;
    if (!isComposerTaskKind(reference.path)) continue;
    const index = value.indexOf(reference.token);
    if (index === -1) continue;
    return {
      kind: reference.path,
      token: reference.token,
      reference,
      index,
    };
  }
  return null;
}

/**
 * Detect a complete inline `/plan ` or `/goal ` command typed immediately before
 * `cursor` (terminated by a single space), preceded by start-of-string,
 * whitespace, an inline chip token, or non-ASCII text (e.g. CJK prose without
 * ASCII path/URL prefixes like `src/plan ` or `https://x/plan `).
 */
export function detectInlineTaskCommand(
  value: string,
  cursor: number,
): { taskKind: ComposerTaskKind; start: number; end: number } | null {
  if (cursor <= 0 || cursor > value.length) return null;
  const before = value.slice(0, cursor);
  const match = /(?:^|([\s\uE000-\uF8FF]|[^\x00-\x7F]))\/(plan|goal) $/i.exec(before);
  if (!match) return null;
  const prefixLen = match[1] ? match[1].length : 0;
  const start = match.index + prefixLen;
  const end = cursor;
  const taskKind = match[2].toLowerCase().startsWith("goal") ? "goal" : "plan";
  return { taskKind, start, end };
}

/**
 * Pin or replace the fixed row-1 col-1 task chip while preserving the exact
 * logical caret position in the user's draft text.
 */
export function applyLeadingTaskChip(options: {
  value: string;
  references: readonly ComposerFileReference[];
  cursor: number;
  taskKind: ComposerTaskKind;
  label: string;
  sessionId: string;
  removeRange?: { start: number; end: number };
}): {
  value: string;
  references: ComposerFileReference[];
  cursor: number;
  token: string;
} {
  let text = options.value;
  let caret = Math.max(0, Math.min(options.cursor, text.length));

  // 1. Remove inline trigger range (e.g. `/plan ` or `/goal`) if present.
  if (options.removeRange) {
    const start = Math.max(0, Math.min(options.removeRange.start, text.length));
    const end = Math.max(start, Math.min(options.removeRange.end, text.length));
    text = text.slice(0, start) + text.slice(end);
    if (caret >= end) {
      caret -= end - start;
    } else if (caret > start) {
      caret = start;
    }
  }

  // 2. Remove any prior task chip token(s) so plan <-> goal stay mutually exclusive.
  const existingTaskTokens = options.references
    .filter((ref) => ref.kind === "task" && ref.token)
    .map((ref) => ref.token!);
  for (const oldToken of existingTaskTokens) {
    let idx = text.indexOf(oldToken);
    while (idx !== -1) {
      text = text.slice(0, idx) + text.slice(idx + oldToken.length);
      if (caret > idx) {
        caret = Math.max(idx, caret - oldToken.length);
      }
      idx = text.indexOf(oldToken);
    }
  }

  // 3. Prepend fresh atomic chip at row 1, col 1 (index 0) and shift caret by +1
  // so the user's logical cursor inside their text never moves!
  const token = nextChipToken();
  const nextValue = token + text;
  const nextCursor = Math.max(1, caret + token.length);
  const keptRefs = options.references.filter((ref) => ref.kind !== "task");
  const taskRef = createFileReference(options.taskKind, options.label, options.sessionId, {
    kind: "task",
    token,
  });

  return {
    value: nextValue,
    references: [taskRef, ...keptRefs],
    cursor: nextCursor,
    token,
  };
}

/**
 * If a task chip was displaced from index 0 (for example by typing before it),
 * float it back to row 1, col 1 while preserving the exact caret offset.
 */
export function enforceLeadingTaskChipPosition(
  value: string,
  references: readonly ComposerFileReference[],
  cursor: number,
): { value: string; cursor: number; changed: boolean } {
  const match = findLeadingTaskChip(value, references);
  if (!match || match.index === 0) {
    return { value, cursor, changed: false };
  }
  const { token, index } = match;
  const stripped = value.slice(0, index) + value.slice(index + token.length);
  const nextValue = token + stripped;
  // Characters before `index` shift right by +token.length; characters after stay aligned.
  let nextCursor = cursor;
  if (cursor <= index) {
    nextCursor = cursor + token.length;
  }
  return {
    value: nextValue,
    cursor: Math.max(token.length, Math.min(nextCursor, nextValue.length)),
    changed: true,
  };
}

/** Remove any leading task chip token and return the task kind + cleaned text/references. */
export function stripTaskChipFromDraft(
  value: string,
  references: readonly ComposerFileReference[],
): {
  taskKind: ComposerTaskKind | null;
  value: string;
  references: ComposerFileReference[];
} {
  const match = findLeadingTaskChip(value, references);
  if (!match) {
    return { taskKind: null, value, references: [...references] };
  }
  const cleanedValue = value.replaceAll(match.token, "");
  const cleanedRefs = references.filter((ref) => ref.kind !== "task");
  return {
    taskKind: match.kind,
    value: cleanedValue,
    references: cleanedRefs,
  };
}

/** Remove any leading task chip while preserving the logical caret in the remaining text. */
export function removeLeadingTaskChipWithCaret(
  value: string,
  references: readonly ComposerFileReference[],
  cursor: number,
): {
  value: string;
  references: ComposerFileReference[];
  cursor: number;
  removed: boolean;
} {
  const match = findLeadingTaskChip(value, references);
  if (!match) {
    return { value, references: [...references], cursor, removed: false };
  }
  const { token, index } = match;
  const nextValue = value.slice(0, index) + value.slice(index + token.length);
  const nextRefs = references.filter((ref) => ref.token !== token && ref.kind !== "task");
  const clamped = Math.max(0, Math.min(cursor, value.length));
  const nextCursor = clamped > index ? Math.max(index, clamped - token.length) : clamped;
  return {
    value: nextValue,
    references: nextRefs,
    cursor: Math.max(0, Math.min(nextCursor, nextValue.length)),
    removed: true,
  };
}

/**
 * Process one non-composing editor input for inline `/plan ` / `/goal `
 * triggers and row-1 col-1 anchoring.
 */
export function normalizeDraftTaskChipInput(options: {
  value: string;
  references: readonly ComposerFileReference[];
  cursor: number;
  sessionId: string;
  labels: Record<ComposerTaskKind, string>;
}): {
  value: string;
  references: ComposerFileReference[];
  cursor: number;
  changed: boolean;
} {
  const inline = detectInlineTaskCommand(options.value, options.cursor);
  if (inline) {
    const applied = applyLeadingTaskChip({
      value: options.value,
      references: options.references,
      cursor: options.cursor,
      taskKind: inline.taskKind,
      label: options.labels[inline.taskKind],
      sessionId: options.sessionId,
      removeRange: { start: inline.start, end: inline.end },
    });
    return {
      value: applied.value,
      references: applied.references,
      cursor: applied.cursor,
      changed: true,
    };
  }
  const anchored = enforceLeadingTaskChipPosition(options.value, options.references, options.cursor);
  if (anchored.changed) {
    return {
      value: anchored.value,
      references: [...options.references],
      cursor: anchored.cursor,
      changed: true,
    };
  }
  return {
    value: options.value,
    references: [...options.references],
    cursor: options.cursor,
    changed: false,
  };
}

/** True when `value` starts with a leading task chip and `cursor` is immediately after it (index 1). */
export function canBackspaceLeadingTaskChip(
  value: string,
  references: readonly ComposerFileReference[],
  selectionStart: number,
  selectionEnd: number,
): LeadingTaskChipMatch | null {
  if (selectionStart !== 1 || selectionEnd !== 1) return null;
  if (!value || !isChipTokenChar(value[0])) return null;
  const match = findLeadingTaskChip(value, references);
  if (!match || match.index !== 0) return null;
  return match;
}

/** True when `value` is empty or holds only the single leading task chip token. */
export function isEmptyDraftOrOnlyTaskChip(
  value: string,
  references: readonly ComposerFileReference[],
): boolean {
  if (value === "") return true;
  const match = findLeadingTaskChip(value, references);
  return match !== null && match.index === 0 && value === match.token;
}

/**
 * Rewrite Chinese IME ideographic comma `、` to `/` either at index 0 of an
 * empty draft or immediately following a solitary leading task chip token.
 */
export function rewriteTaskAwareIdeographicCommaTrigger(
  source: string,
  references: readonly ComposerFileReference[],
): string {
  const match = findLeadingTaskChip(source, references);
  if (match && match.index === 0) {
    const afterChip = source.slice(match.token.length);
    const rewrittenAfter = rewriteIdeographicCommaTrigger(afterChip);
    return rewrittenAfter === afterChip ? source : match.token + rewrittenAfter;
  }
  return rewriteIdeographicCommaTrigger(source);
}

/**
 * Deduplicate any extra `kind === "task"` chips (keeping at most one) and
 * guarantee the surviving task chip stays anchored at index 0.
 */
export function normalizeAppliedTaskChips(
  value: string,
  references: readonly ComposerFileReference[],
  cursor: number,
): {
  value: string;
  references: ComposerFileReference[];
  cursor: number;
} {
  let text = value;
  let caret = Math.max(0, Math.min(cursor, text.length));
  const kept: ComposerFileReference[] = [];
  let seenTask = false;
  for (const reference of references) {
    if (reference.kind !== "task") {
      kept.push(reference);
      continue;
    }
    if (!seenTask && reference.token && text.includes(reference.token)) {
      seenTask = true;
      kept.push(reference);
      continue;
    }
    if (reference.token) {
      let idx = text.indexOf(reference.token);
      while (idx !== -1) {
        text = text.slice(0, idx) + text.slice(idx + reference.token.length);
        if (caret > idx) caret = Math.max(idx, caret - reference.token.length);
        idx = text.indexOf(reference.token);
      }
    }
  }
  const anchored = enforceLeadingTaskChipPosition(text, kept, caret);
  return {
    value: anchored.value,
    references: kept,
    cursor: anchored.cursor,
  };
}
