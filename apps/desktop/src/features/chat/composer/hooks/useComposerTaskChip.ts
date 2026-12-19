/**
 * Composer leading task chip (`/plan`, `/goal`) controller.
 *
 * Bridges pure `task-chip.ts` state transitions with `ComposerDraftController`
 * so `+` menu clicks, slash autocomplete accepts, and Backspace deletion all
 * anchor the chip at row 1 col 1 without ever shifting the user's logical caret.
 */
import { useEffect, useMemo, useRef } from "react";
import type { TFunction } from "i18next";
import { editorSelectionRange, readEditorValue } from "../editor";
import {
  applyLeadingTaskChip,
  canBackspaceLeadingTaskChip,
  findLeadingTaskChip,
  removeLeadingTaskChipWithCaret,
  type ComposerTaskKind,
} from "../task-chip";
import { subscribeComposerTaskChipRequest } from "../task-chip-intent";
import type { ComposerDraftController } from "./useComposerDraft";

export function useComposerTaskChip({
  draft,
  t,
  invalidateComposerTransforms,
}: {
  draft: ComposerDraftController;
  t: TFunction;
  invalidateComposerTransforms: () => void;
}) {
  const activeTaskKind = useMemo<ComposerTaskKind | null>(
    () => findLeadingTaskChip(draft.value, draft.activeFileReferences)?.kind ?? null,
    [draft.value, draft.activeFileReferences],
  );

  const labelFor = (taskKind: ComposerTaskKind): string =>
    taskKind === "goal" ? t("settings.modeGoal") : t("settings.modePlan");

  /** Toggle or switch Plan/Goal from the bottom-left `+` menu without moving the caret. */
  const toggleTaskChip = (taskKind: ComposerTaskKind) => {
    const liveValue = draft.readLiveDraft();
    const refs = draft.fileReferencesRef.current;
    const caret = draft.currentCaret();
    invalidateComposerTransforms();
    const current = findLeadingTaskChip(liveValue, refs);
    if (current && current.kind === taskKind) {
      const removed = removeLeadingTaskChipWithCaret(liveValue, refs, caret);
      if (removed.removed) {
        draft.applyEditorDraft(removed.value, removed.references, removed.cursor, true);
      }
      return;
    }
    const applied = applyLeadingTaskChip({
      value: liveValue,
      references: refs,
      cursor: caret,
      taskKind,
      label: labelFor(taskKind),
      sessionId: draft.referenceSessionId,
    });
    draft.applyEditorDraft(applied.value, applied.references, applied.cursor, true);
  };

  /** Apply Plan/Goal from slash autocomplete after the `/plan` or `/goal` token is stripped. */
  const activateTaskChip = (
    taskKind: ComposerTaskKind,
    override?: { value: string; cursor: number },
  ) => {
    const baseValue = override ? override.value : draft.readLiveDraft();
    const baseCursor = override ? override.cursor : draft.currentCaret();
    invalidateComposerTransforms();
    const applied = applyLeadingTaskChip({
      value: baseValue,
      references: draft.fileReferencesRef.current,
      cursor: baseCursor,
      taskKind,
      label: labelFor(taskKind),
      sessionId: draft.referenceSessionId,
    });
    draft.applyEditorDraft(applied.value, applied.references, applied.cursor, true);
  };

  /** Delete the leading task chip on Backspace when caret sits immediately after it (index 1). */
  const handleBackspaceLeadingTaskChip = (): boolean => {
    const element = draft.ref.current;
    if (!element) return false;
    const liveValue = readEditorValue(element);
    const { start, end } = editorSelectionRange(element);
    const match = canBackspaceLeadingTaskChip(
      liveValue,
      draft.fileReferencesRef.current,
      start,
      end,
    );
    if (!match) return false;
    invalidateComposerTransforms();
    const removed = removeLeadingTaskChipWithCaret(
      liveValue,
      draft.fileReferencesRef.current,
      start,
    );
    if (!removed.removed) return false;
    draft.applyEditorDraft(removed.value, removed.references, removed.cursor, true);
    return true;
  };

  const activateTaskChipRef = useRef(activateTaskChip);
  activateTaskChipRef.current = activateTaskChip;
  useEffect(
    () => subscribeComposerTaskChipRequest((taskKind) => activateTaskChipRef.current(taskKind)),
    [],
  );

  return {
    activeTaskKind,
    toggleTaskChip,
    activateTaskChip,
    handleBackspaceLeadingTaskChip,
  };
}
