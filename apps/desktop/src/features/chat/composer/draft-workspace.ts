/**
 * Pure draft helpers extracted from `useComposerDraft.ts` to keep the hook
 * focused on contenteditable lifecycle and under the 800-LOC budget.
 */
import type { TFunction } from "i18next";
import { api } from "../../../lib/api";
import { sessionAllows } from "../../../lib/remote-session-safety";
import { useAppStore } from "../../../stores/app-store";
import {
  editorSelectionRange,
  isEditableTextReference,
  isPersistedScratchReference,
  readEditorValue,
  type ComposerFileReference,
} from "./editor";

/** Strip workspace-relative file references when the user switches projects. */
export function pruneWorkspaceReferences(
  references: readonly ComposerFileReference[],
  source: string,
  caret: number,
): { kept: ComposerFileReference[]; nextValue?: string; nextCaret?: number } | null {
  const survives = (fileReference: ComposerFileReference) =>
    Boolean(fileReference.plugin) ||
    fileReference.kind === "session" ||
    fileReference.kind === "agent" ||
    fileReference.kind === "skill" ||
    fileReference.kind === "task" ||
    fileReference.path.startsWith("pi-draft:") ||
    isPersistedScratchReference(fileReference.path);
  const kept = references.filter(survives);
  if (kept.length === references.length) return null;
  const droppedTokens = new Set(
    references
      .filter((fileReference) => !survives(fileReference))
      .flatMap((fileReference) => (fileReference.token ? [fileReference.token] : [])),
  );
  if (droppedTokens.size === 0) return { kept };
  let nextValue = "";
  let nextCaret = caret;
  let index = 0;
  for (const char of Array.from(source)) {
    if (droppedTokens.has(char)) {
      if (index < caret) nextCaret -= char.length;
    } else {
      nextValue += char;
    }
    index += char.length;
  }
  return {
    kept,
    nextValue,
    nextCaret: Math.max(0, Math.min(nextCaret, nextValue.length)),
  };
}

/** Expand an inline editable text attachment chip back into raw text inside the draft. */
export async function expandEditableTextChip({
  token,
  inputBlocked,
  editorRef,
  referenceByTokenRef,
  fileReferencesRef,
  t,
  invalidateComposerTransforms,
  applyEditorDraft,
}: {
  token: string;
  inputBlocked: boolean;
  editorRef: { current: HTMLDivElement | null };
  referenceByTokenRef: { current: Map<string, ComposerFileReference> };
  fileReferencesRef: { current: ComposerFileReference[] };
  t: TFunction;
  invalidateComposerTransforms: () => void;
  applyEditorDraft: (
    nextText: string,
    nextReferences: ComposerFileReference[],
    caret: number,
  ) => void;
}): Promise<void> {
  if (inputBlocked) return;
  const reference = referenceByTokenRef.current.get(token);
  const editor = editorRef.current;
  if (!reference || !isEditableTextReference(reference) || !editor) return;
  if (!readEditorValue(editor).includes(token)) return;
  const sourceSessionId = reference.sessionId;
  try {
    const state = useAppStore.getState();
    if (!sessionAllows(state.sessions.find((item) => item.id === sourceSessionId), "canAttach")) return;
    const result = await api.fsRead(reference.path, reference.mimeType, sourceSessionId);
    if (result.kind !== "text" || result.content === undefined) {
      const message =
        result.kind === "tooLarge"
          ? t("panel.files.tooLarge")
          : result.kind === "binary"
            ? t("panel.files.binary")
            : t("panel.files.error");
      useAppStore.getState().showToast(message, { variant: "error" });
      return;
    }
    const liveEditor = editorRef.current;
    const liveReference = referenceByTokenRef.current.get(token);
    if (
      !liveEditor ||
      (useAppStore.getState().activeSessionId ?? "") !== sourceSessionId ||
      !liveReference ||
      liveReference.sessionId !== sourceSessionId ||
      liveReference.path !== reference.path
    ) {
      return;
    }
    const source = readEditorValue(liveEditor);
    const index = source.indexOf(token);
    if (index === -1) return;
    const nextText =
      source.slice(0, index) + result.content + source.slice(index + token.length);
    const nextReferences = fileReferencesRef.current.filter(
      (fileReference) => fileReference.token !== token,
    );
    invalidateComposerTransforms();
    applyEditorDraft(nextText, nextReferences, index + result.content.length);
  } catch (error) {
    useAppStore.getState().showToast(
      error instanceof Error ? error.message : String(error),
      { variant: "error" },
    );
  }
}

export function editorTextAndCaret(
  element: HTMLDivElement | null,
  fallbackValue: string,
): { source: string; caret: number } {
  const source = element ? readEditorValue(element) : fallbackValue;
  const caret = element ? editorSelectionRange(element).start : source.length;
  return { source, caret };
}
