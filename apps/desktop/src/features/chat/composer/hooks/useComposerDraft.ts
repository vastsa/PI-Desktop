import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { TFunction } from "i18next";
import {
  fileLineLabel,
  rewriteIdeographicCommaTrigger,
} from "@pi-desktop/shared";
import { useAppStore } from "../../../../stores/app-store";
import { sessionAllows } from "../../../../lib/remote-session-safety";
import { api } from "../../../../lib/api";
import type { ComposerDraftSnapshot } from "../../../../lib/composer-smart-stop";
import {
  bindRevisionDraft,
  captureComposerDraft,
  deleteComposerDraft,
  draftFileReference,
  draftKeyForSession,
  draftOwnerSessionId,
  flushScheduledHomeDraftAdopt,
  isHomeDraftKey,
  pruneComposerDrafts,
  readComposerDraft,
  readComposerDraftRevision,
  sameDraftFileReference,
  snapshotComposerDraft,
  writeComposerDraft,
  markComposerDraftEdited,
} from "../../../../lib/composer-draft-cache";
import {
  editorSelectionRange,
  createFileReference,
  isEditableTextReference,
  isPersistedScratchReference,
  isPluginMark,
  nextChipToken,
  paintEditorValue,
  readEditorValue,
  setEditorCaret,
  syncTailPlaceholder,
  tailBreakFragment,
  type ComposerFileReference,
} from "../editor";
import { deleteComposerSelection } from "../native-deletion";
import type { ComposerPrefill } from "../model";
import { useComposerImagePreview, type ComposerImagePreviewController } from "./useComposerImagePreview";

import { attachImageTokens } from "../image-attachments";
import { detachDirectoryTokens } from "../directory-attachments";

function restoreDraftAttachments(text: string, references: ComposerFileReference[]) {
  const draft = detachDirectoryTokens(text, references);
  return attachImageTokens(draft.text, draft.references, nextChipToken);
}

function draftAfterWorkspaceChange(text: string, references: ComposerFileReference[], caret = text.length) {
  const kept: ComposerFileReference[] = [];
  const droppedTokens = new Set<string>();
  for (const reference of references) {
    if (reference.plugin || reference.kind === "session" || reference.kind === "agent" || reference.kind === "skill" ||
        (!reference.lineRange && isPersistedScratchReference(reference.path))) {
      kept.push(reference);
    } else if (reference.token) {
      droppedTokens.add(reference.token);
    }
  }
  if (kept.length === references.length) return { text, references, caret };

  let nextText = "";
  let index = 0;
  let nextCaret = caret;
  for (const char of text) {
    if (droppedTokens.has(char)) {
      if (index < caret) nextCaret -= char.length;
    } else {
      nextText += char;
    }
    index += char.length;
  }
  return { text: nextText, references: kept, caret: Math.max(0, Math.min(nextCaret, nextText.length)) };
}

type ComposerSession = { id: string };

export type ComposerDraftController = {
  imagePreview: ComposerImagePreviewController;
  removeImage: (id: string) => void;
  ref: RefObject<HTMLDivElement | null>;
  draftKey: string;
  referenceSessionId: string;
  value: string;
  setValue: Dispatch<SetStateAction<string>>;
  valueRef: { current: string };
  cursor: number;
  setCursor: Dispatch<SetStateAction<number>>;
  composing: boolean;
  setComposing: (next: boolean) => void;
  inputFocused: boolean;
  setInputFocused: Dispatch<SetStateAction<boolean>>;
  placeholderIndex: number;
  fileReferences: ComposerFileReference[];
  setFileReferences: Dispatch<SetStateAction<ComposerFileReference[]>>;
  activeFileReferences: ComposerFileReference[];
  referenceByToken: Map<string, ComposerFileReference>;
  fileReferencesRef: { current: ComposerFileReference[] };
  referenceByTokenRef: { current: Map<string, ComposerFileReference> };
  removeChipByTokenRef: { current: (token: string) => void };
  updateCursor: (next: number) => void;
  handleInput: (source: string, caret: number, composing?: boolean) => string;
  readLiveDraft: () => string;
  persistDraft: (key?: string) => void;
  paintCurrentDraft: (element: HTMLElement, nextValue: string) => void;
  commitEditorDom: () => void;
  insertNewlineInEditor: (atEnd: boolean) => void;
  removeDirectoryReference: (id: string) => void;
  /** Set the draft; `focus` false leaves focus where it is (plugin writes). */
  applyEditorDraft: (
    nextText: string,
    nextReferences: ComposerFileReference[],
    caret: number,
    focus?: boolean,
  ) => void;
  snapshotReferences: (sourceSessionId: string) => ComposerDraftSnapshot["fileReferences"];
  draftSnapshot: (text: string) => ComposerDraftSnapshot;
  draftRevision: (key: string) => number;
  clearDraftForKey: (
    key: string,
    expectedRevision?: number,
    submitted?: ComposerDraftSnapshot,
  ) => void;
  restoreDraftForKey: (key: string, snapshot: ComposerDraftSnapshot) => void;

};
type UseComposerDraftOptions = {
  variant: "home" | "docked";
  activeSessionId: string | null | undefined;
  workspacePath: string;
  sessions: readonly ComposerSession[];
  composerPrefill: {
    sessionId: string;
    text: string;
    fileReferences: ComposerDraftSnapshot["fileReferences"];
  } | null;
  clearComposerPrefill: () => void;
  prefill?: ComposerPrefill | null;
  t: TFunction;
  invalidateComposerTransforms: () => void;
  inputBlocked: boolean;
  revisionProposalId?: string;
};

/**
 * Own the contenteditable draft lifecycle and its session-scoped cache.
 * Attachments and submission consume this controller instead of reaching into
 * the DOM or duplicating draft switching rules.
 */
export function useComposerDraft({
  variant,
  activeSessionId,
  workspacePath,
  sessions,
  composerPrefill,
  clearComposerPrefill,
  prefill,
  t,
  invalidateComposerTransforms,
  inputBlocked,
  revisionProposalId,
}: UseComposerDraftOptions): ComposerDraftController {
  const draftKey = draftKeyForSession(activeSessionId, workspacePath);
  const referenceSessionId = activeSessionId ?? "";
  const initialDraft = readComposerDraft(draftKey);
  // Images are inline chips, so a draft cached by an older build regains one
  // token per attachment instead of dropping its chip.
  const [initialDraftState] = useState(() => {
    const references = (initialDraft?.fileReferences ?? []).map((fileReference) =>
      createFileReferenceFromSnapshot(fileReference, referenceSessionId),
    );
    return restoreDraftAttachments(initialDraft?.text ?? "", references);
  });
  const [value, renderValue] = useState(initialDraftState.text);
  const [fileReferences, setFileReferences] = useState<ComposerFileReference[]>(
    initialDraftState.references,
  );
  const [cursor, setCursor] = useState(initialDraftState.text.length);
  // `onSelect` fires on every caret move; avoid re-rendering for an unchanged
  // cursor so autocomplete trigger detection stays quiet.
  const updateCursor = (next: number) =>
    setCursor((current) => (current === next ? current : next));
  const [composing, setComposingState] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [placeholderIndex, setPlaceholderIndex] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const placeholderContextRef = useRef(`${variant}:${draftKey}`);
  const draftKeyRef = useRef(draftKey);
  const displayedProposal = useRef({ draftKey, revisionProposalId });
  displayedProposal.current = { draftKey, revisionProposalId };
  const setValue = (text: string) => {
    const key = draftKeyRef.current;
    const displayed = displayedProposal.current;
    bindRevisionDraft(key, text, displayed.draftKey === key ? displayed.revisionProposalId : undefined);
    renderValue(text);
  };
  const workspacePathRef = useRef(workspacePath);
  workspacePathRef.current = workspacePath;
  const previousWorkspacePathRef = useRef(initialDraft?.workspacePath ?? workspacePath);

  // Keep one guidance copy stable until the user changes page or session.
  useEffect(() => {
    const nextContext = `${variant}:${draftKey}`;
    if (placeholderContextRef.current === nextContext) return;
    placeholderContextRef.current = nextContext;
    setPlaceholderIndex((current) => (current + 1) % 3);
  }, [draftKey, variant]);

  const valueRef = useRef(value);
  valueRef.current = value;
  const compositionRef = useRef<{ draftKey: string; empty: boolean } | null>(null);
  const setComposing = (next: boolean) => {
    if (next) {
      compositionRef.current = { draftKey: draftKeyRef.current, empty: valueRef.current === "" };
    }
    setComposingState(next);
  };
  const fileReferencesRef = useRef(fileReferences);
  fileReferencesRef.current = fileReferences;

  // Expose React-compatible setters while recording only real content changes.
  const setDraftValue: Dispatch<SetStateAction<string>> = (action) => {
    const current = valueRef.current;
    const next = typeof action === "function" ? action(current) : action;
    if (next !== current) {
      compositionRef.current = null;
      markComposerDraftEdited(draftKeyRef.current);
      valueRef.current = next;
    }
    setValue(next);
  };
  const setDraftFileReferences: Dispatch<SetStateAction<ComposerFileReference[]>> = (action) => {
    const current = fileReferencesRef.current;
    const next = typeof action === "function" ? action(current) : action;
    const currentOwned = current.filter((reference) => reference.sessionId === referenceSessionId);
    const nextOwned = next.filter((reference) => reference.sessionId === referenceSessionId);
    const changed = currentOwned.length !== nextOwned.length || currentOwned.some((reference, index) =>
      !sameDraftFileReference(reference, nextOwned[index]));
    if (changed) markComposerDraftEdited(draftKeyRef.current);
    fileReferencesRef.current = next;
    setFileReferences(next);
  };
  const activeFileReferences = fileReferences.filter(
    (fileReference) => fileReference.sessionId === referenceSessionId,
  );
  const referenceByToken = useMemo(() => {
    const map = new Map<string, ComposerFileReference>();
    for (const fileReference of activeFileReferences) {
      if (fileReference.token) map.set(fileReference.token, fileReference);
    }
    return map;
  }, [activeFileReferences]);
  // Native undo restores chip DOM, but deletion has already removed its metadata.
  const deletedReferencesRef = useRef(new Map<string, ComposerFileReference>());
  useEffect(() => {
    deletedReferencesRef.current.clear();
    // Observe every transition, including A -> B -> A in one React batch.
    return useAppStore.subscribe((state, previous) => {
      if ((state.workspace?.path ?? "") !== (previous.workspace?.path ?? "")) {
        deletedReferencesRef.current.clear();
      }
    });
  }, [draftKey]);

  const reconcileEditorReferences = (text: string) => {
    const current = fileReferencesRef.current;
    const next = current.filter((reference) => {
      if (!reference.token || text.includes(reference.token)) return true;
      deletedReferencesRef.current.set(reference.token, reference);
      return false;
    });
    // Only recover an actual restored chip, never a pasted private-use character.
    for (const chip of ref.current?.querySelectorAll<HTMLElement>(".composer-chip") ?? []) {
      const token = chip.dataset.token ?? "";
      const reference = deletedReferencesRef.current.get(token);
      if (!reference || !text.includes(token)) continue;
      if (!next.some((item) => item.token === token)) next.push(reference);
      deletedReferencesRef.current.delete(token);
    }
    if (next.length === current.length && next.every((reference, index) => reference === current[index])) return;
    fileReferencesRef.current = next;
    setFileReferences(next);
  };

  const referenceByTokenRef = useRef(referenceByToken);
  referenceByTokenRef.current = referenceByToken;
  const imagePreview = useComposerImagePreview({ references: fileReferences, value, sessionId: referenceSessionId, editorRef: ref });
  const removeChipByTokenRef = useRef<(token: string) => void>(() => {});
  const expandTextReferenceRef = useRef<(token: string) => void>(() => {});
  const openImageReferenceRef = useRef<(token: string) => void>(() => {});
  openImageReferenceRef.current = (token) => {
    const reference = referenceByTokenRef.current.get(token);
    if (reference) imagePreview.open(reference);
  };
  const openSessionReferenceRef = useRef<(token: string) => void>(() => {});
  openSessionReferenceRef.current = (token) => {
    const reference = referenceByTokenRef.current.get(token);
    if (!reference || reference.kind !== "session") return;
    void useAppStore.getState().selectSession(reference.path).catch(() => undefined);
  };
  const pendingEditorCaretRef = useRef<number | null>(
    initialDraft?.text ? initialDraft.text.length : null,
  );
  // `null` forces the first paint because React does not render children into
  // the contenteditable. Native typing keeps the value synchronized without
  // rewriting the DOM or disturbing the caret.
  const editorValueRef = useRef<string | null>(null);

  const readLiveDraft = () =>
    ref.current ? readEditorValue(ref.current) : valueRef.current;
  const persistDraft = (key = draftKeyRef.current, workspace = workspacePathRef.current) =>
    captureComposerDraft(
      key,
      readLiveDraft(),
      fileReferencesRef.current,
      workspace,
    );

  const paintCurrentDraft = (element: HTMLElement, nextValue: string) => {
    paintEditorValue(
      element,
      nextValue,
      referenceByTokenRef.current,
      (reference) =>
        t(isPluginMark(reference) || reference.kind === "skill" ? "chat.removePluginMark" : "chat.removeFileReference", {
          name: reference.lineRange ? fileLineLabel(reference.name, reference.lineRange) : reference.name,
        }),
      (token) => removeChipByTokenRef.current(token),
      (token) => expandTextReferenceRef.current(token),
      (token) => openImageReferenceRef.current(token),
      (token) => openSessionReferenceRef.current(token),
    );
    editorValueRef.current = nextValue;
  };

  // An empty last line needs a break of its own: Chromium drops the draft's last
  // break, so the line would collapse onto the line above. The placeholder holds
  // no text, and every read and caret path counts it as zero characters.
  useLayoutEffect(() => {
    const element = ref.current;
    if (element) syncTailPlaceholder(element);
  }, [value]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (editorValueRef.current === value) return;
    paintCurrentDraft(element, value);
    const pendingCaret = pendingEditorCaretRef.current;
    if (pendingCaret !== null) {
      pendingEditorCaretRef.current = null;
      setEditorCaret(element, pendingCaret);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- callback closes over refs
  }, [value, referenceByToken]);

  useEffect(() => {
    const handler = () => {
      const element = ref.current;
      if (!element) return;
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const anchor = selection.anchorNode;
      if (anchor && !element.contains(anchor)) return;
      const { start } = editorSelectionRange(element);
      updateCursor(start);
    };
    document.addEventListener("selectionchange", handler);
    return () => document.removeEventListener("selectionchange", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- updateCursor is stable
  }, []);

  const removeChipByToken = (token: string) => {
    const element = ref.current;
    if (!element) return;
    if (referenceByTokenRef.current.get(token)?.kind === "skill") {
      const chip = element.querySelector<HTMLElement>(`.composer-chip[data-token="${CSS.escape(token)}"]`);
      const selection = element.ownerDocument.getSelection();
      if (!chip || !selection) return;
      // Use the same native transaction as deleting a selected Skill by key.
      element.focus();
      const range = element.ownerDocument.createRange();
      range.selectNode(chip);
      selection.removeAllRanges();
      selection.addRange(range);
      deleteComposerSelection(element);
      return;
    }
    const source = readEditorValue(element);
    const index = source.indexOf(token);
    if (index === -1) return;
    const next = source.slice(0, index) + source.slice(index + 1);
    markComposerDraftEdited(draftKeyRef.current);
    invalidateComposerTransforms();
    // Leave the DOM value stale so the layout effect removes the chip.
    pendingEditorCaretRef.current = index;
    setValue(next);
    setCursor(index);
    setFileReferences((current) =>
      current.filter((fileReference) => fileReference.token !== token),
    );
  };
  removeChipByTokenRef.current = removeChipByToken;

  /** Commit a native contenteditable input while preserving IME correction. */
  const handleInput = (source: string, caret: number, composingInput = false): string => {
    if (composingInput && compositionRef.current?.draftKey !== draftKeyRef.current) {
      compositionRef.current = { draftKey: draftKeyRef.current, empty: valueRef.current === "" };
    }
    // Pre-edit updates already change valueRef; retain whether this composition began empty.
    const startedEmpty =
      compositionRef.current?.draftKey === draftKeyRef.current && compositionRef.current.empty;
    const nextValue =
      !composingInput && (valueRef.current === "" || startedEmpty)
        ? rewriteIdeographicCommaTrigger(source)
        : source;
    if (!composingInput) compositionRef.current = null;
    markComposerDraftEdited(draftKeyRef.current);
    invalidateComposerTransforms();
    if (nextValue === source) {
      editorValueRef.current = nextValue;
    } else {
      // Leave the DOM value stale so the sync effect repaints the substituted
      // trigger and restores the caret after it.
      pendingEditorCaretRef.current = caret;
    }
    valueRef.current = nextValue;
    setValue(nextValue);
    reconcileEditorReferences(nextValue);
    updateCursor(caret);
    return nextValue;
  };

  /** Commit a manual DOM edit back into React state (no input event fires). */
  const commitEditorDom = () => {
    const element = ref.current;
    if (!element) return;
    const nextValue = readEditorValue(element);
    const { start } = editorSelectionRange(element);
    compositionRef.current = null;
    markComposerDraftEdited(draftKeyRef.current);
    invalidateComposerTransforms();
    editorValueRef.current = nextValue;
    valueRef.current = nextValue;
    setValue(nextValue);
    reconcileEditorReferences(nextValue);
    updateCursor(start);
  };

  /** Use one native edit so a failed break cannot damage the draft or its history. */
  const insertNewlineInEditor = (atEnd: boolean) => {
    const element = ref.current;
    if (!element) return;
    const doc = element.ownerDocument;
    const inserted = atEnd
      ? doc.execCommand("insertHTML", false, tailBreakFragment())
      : doc.execCommand("insertLineBreak");
    if (!inserted) {
      useAppStore.getState().showToast(t("chat.lineBreakFailed"), { variant: "error" });
      return;
    }
    if (atEnd) {
      commitEditorDom();
      // The native edit leaves the caret beyond the layout-only final break.
      setEditorCaret(element, readEditorValue(element).length);
    }
  };

  // Replace the previous session’s draft before the new conversation is painted.
  useLayoutEffect(() => {
    const previousKey = draftKeyRef.current;
    if (previousKey !== draftKey) {
      compositionRef.current = null;
      invalidateComposerTransforms();
      persistDraft(previousKey, previousWorkspacePathRef.current);
      if (isHomeDraftKey(previousKey)) flushScheduledHomeDraftAdopt(draftKey, previousKey);
      draftKeyRef.current = draftKey;
      const nextDraft = readComposerDraft(draftKey);
      previousWorkspacePathRef.current = workspacePath;
      const nextReferences = (nextDraft?.fileReferences ?? []).map((fileReference) =>
        createFileReferenceFromSnapshot(fileReference, referenceSessionId),
      );
      const restored = restoreDraftAttachments(nextDraft?.text ?? "", nextReferences);
      // Validate the incoming snapshot before the editor stops displaying the old draft.
      const nextDraftState = nextDraft?.workspacePath !== undefined && nextDraft.workspacePath !== workspacePath
        ? draftAfterWorkspaceChange(restored.text, restored.references)
        : restored;
      if (nextDraftState.references !== restored.references) markComposerDraftEdited(draftKey);
      valueRef.current = nextDraftState.text;
      fileReferencesRef.current = nextDraftState.references;
      renderValue(nextDraftState.text);
      setFileReferences(nextDraftState.references);
      setCursor(nextDraftState.text.length);
      return;
    }
    // Current drafts are serialized lazily on switch, unmount, blur, or a
    // snapshot request; plain typing does not serialize on every keystroke.
  }, [draftKey, referenceSessionId, workspacePath]);

  useEffect(() => {
    captureComposerDraft(
      draftKey,
      valueRef.current,
      fileReferencesRef.current,
      workspacePath,
    );
  }, [draftKey, fileReferences, referenceSessionId, workspacePath]);

  useEffect(() => {
    pruneComposerDrafts([
      draftKey,
      ...sessions.map((session) => session.id),
    ]);
  }, [draftKey, sessions]);

  useLayoutEffect(() => {
    return () => {
      persistDraft(draftKeyRef.current);
    };
  }, []);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        persistDraft();
        return;
      }
      const element = ref.current;
      if (!element) return;
      const live = readEditorValue(element);
      const expected = valueRef.current;
      if (live === expected) return;
      if (!live && expected) {
        paintCurrentDraft(element, expected);
        setEditorCaret(element, expected.length);
        return;
      }
      commitEditorDom();
    };
    const onWindowBlur = () => persistDraft();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onVisibility);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onVisibility);
      window.removeEventListener("blur", onWindowBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- callbacks close over refs
  }, []);

  useEffect(() => {
    // A remount restores this workspace's draft; only a real workspace change
    // invalidates its relative file references.
    if (previousWorkspacePathRef.current === workspacePath) return;
    compositionRef.current = null;
    previousWorkspacePathRef.current = workspacePath;
    const element = ref.current;
    const source = readLiveDraft();
    const current = fileReferencesRef.current;
    const next = draftAfterWorkspaceChange(source, current, element ? editorSelectionRange(element).start : source.length);
    if (next.references === current) return;
    markComposerDraftEdited(draftKeyRef.current);
    if (next.text !== source) {
      pendingEditorCaretRef.current = next.caret;
      setValue(next.text);
      setCursor(next.caret);
    }
    setFileReferences(next.references);
  }, [workspacePath]);

  useEffect(() => {
    if (!composerPrefill || composerPrefill.sessionId !== activeSessionId) return;
    compositionRef.current = null;
    markComposerDraftEdited(draftKeyForSession(composerPrefill.sessionId));
    const prefilledReferences = composerPrefill.fileReferences.map((fileReference) =>
      createFileReferenceFromSnapshot(fileReference, composerPrefill.sessionId),
    );
    const prefilled = restoreDraftAttachments(composerPrefill.text, prefilledReferences);
    setValue(prefilled.text);
    setFileReferences((current) => [
      ...current.filter(
        (fileReference) => fileReference.sessionId !== composerPrefill.sessionId,
      ),
      ...prefilled.references,
    ]);
    clearComposerPrefill();
    requestAnimationFrame(() => {
      const element = ref.current;
      if (!element) return;
      element.focus();
      setEditorCaret(element, readEditorValue(element).length);
    });
  }, [activeSessionId, composerPrefill, clearComposerPrefill]);

  useEffect(() => {
    if (!prefill?.text) return;
    compositionRef.current = null;
    markComposerDraftEdited(draftKeyRef.current);
    setValue(prefill.text);
    setFileReferences([]);
    requestAnimationFrame(() => {
      const element = ref.current;
      if (!element) return;
      element.focus();
      setEditorCaret(element, readEditorValue(element).length);
    });
  }, [prefill]);

  const applyEditorDraft = (
    nextText: string,
    nextReferences: ComposerFileReference[],
    caret: number,
    focus = true,
  ) => {
    compositionRef.current = null;
    const entered = restoreDraftAttachments(nextText, nextReferences);
    nextText = entered.text;
    nextReferences = entered.references;
    markComposerDraftEdited(draftKeyRef.current);
    // A token may now refer to a different attachment even when text is equal.
    editorValueRef.current = null;
    // A caret placed in an unfocused editor would focus it, so a write that
    // leaves focus alone places none.
    pendingEditorCaretRef.current = focus || document.activeElement === ref.current ? caret : null;
    setValue(nextText);
    setCursor(caret);
    setFileReferences(nextReferences);
    if (!focus) return;
    requestAnimationFrame(() => {
      const element = ref.current;
      if (!element) return;
      element.focus();
      setEditorCaret(element, caret);
    });
  };

  const expandTextReference = async (token: string) => {
    if (inputBlocked) return;
    const reference = referenceByTokenRef.current.get(token);
    const editor = ref.current;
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
      const liveEditor = ref.current;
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
  };
  expandTextReferenceRef.current = expandTextReference;

  const snapshotReferences = (sourceSessionId: string) =>
    fileReferencesRef.current
      .filter((fileReference) => fileReference.sessionId === sourceSessionId)
      .map(draftFileReference);

  const clearDraftForKey = (
    key: string,
    expectedRevision?: number,
    submitted?: ComposerDraftSnapshot,
  ) => {
    const { activeSessionId: currentSessionId, workspace } = useAppStore.getState();
    const currentKey = draftKeyForSession(currentSessionId, workspace?.path);
    if (expectedRevision !== undefined && readComposerDraftRevision(key) !== expectedRevision) return;
    // Command completion owns only its submitted draft, including when the
    // user has left this session and its newer draft now lives in the cache.
    if (submitted) {
      const current = currentKey === key && ref.current
        ? snapshotComposerDraft(readLiveDraft(), fileReferencesRef.current, key)
        : readComposerDraft(key);
      if (!current || current.text.trim() !== submitted.text ||
        current.fileReferences.length !== submitted.fileReferences.length ||
        current.fileReferences.some((reference, index) =>
          !sameDraftFileReference(reference, submitted.fileReferences[index]))) return;
    }
    invalidateComposerTransforms();
    deleteComposerDraft(key);
    if (currentKey !== key) return;
    deletedReferencesRef.current.clear();
    valueRef.current = "";
    if (ref.current) paintCurrentDraft(ref.current, "");
    setValue("");
    const owner = draftOwnerSessionId(key);
    // A rejected send can resume before React commits the cleared state.
    const remaining = fileReferencesRef.current.filter((reference) => reference.sessionId !== owner);
    fileReferencesRef.current = remaining;
    setFileReferences(remaining);
    setCursor(0);
  };

  const restoreDraftForKey = (key: string, snapshot: ComposerDraftSnapshot) => {
    const { activeSessionId: currentActiveSessionId, workspace } = useAppStore.getState();
    const currentKey = draftKeyForSession(currentActiveSessionId, workspace?.path);
    if (currentKey !== key) {
      const cached = readComposerDraft(key);
      if (!cached?.text && !cached?.fileReferences.length) {
        markComposerDraftEdited(key);
        writeComposerDraft(key, snapshot);
      }
      return;
    }
    if (valueRef.current.trim()) return;
    if (fileReferencesRef.current.some((reference) => reference.sessionId === (currentActiveSessionId ?? ""))) return;
    markComposerDraftEdited(key);
    const sessionId = currentActiveSessionId ?? "";
    const restoredReferences = snapshot.fileReferences.map((fileReference) =>
      createFileReferenceFromSnapshot(fileReference, sessionId),
    );
    const restored = restoreDraftAttachments(snapshot.text, restoredReferences);
    setValue(restored.text);
    setFileReferences((current) => [
      ...current.filter((fileReference) => fileReference.sessionId !== sessionId),
      ...restored.references,
    ]);
    setCursor(restored.text.length);
  };

  const draftSnapshot = (text: string): ComposerDraftSnapshot => ({
    text: text.trim(),
    fileReferences: activeFileReferences
      .filter(
        (fileReference) =>
          !fileReference.token || text.includes(fileReference.token),
      )
      .map(draftFileReference),
  });

  return {
    imagePreview,
    removeImage: (id) => {
      if (inputBlocked) return;
      invalidateComposerTransforms();
      setDraftFileReferences((current) => current.filter((reference) => reference.id !== id));
      ref.current?.focus();
    },
    ref,
    draftKey,
    referenceSessionId,
    value,
    setValue: setDraftValue,
    valueRef,
    cursor,
    setCursor,
    composing,
    setComposing,
    inputFocused,
    setInputFocused,
    placeholderIndex,
    fileReferences,
    setFileReferences: setDraftFileReferences,
    activeFileReferences,
    referenceByToken,
    fileReferencesRef,
    referenceByTokenRef,
    removeChipByTokenRef,
    updateCursor,
    handleInput,
    readLiveDraft,
    persistDraft,
    paintCurrentDraft,
    commitEditorDom,
    insertNewlineInEditor,
    removeDirectoryReference: (id) => setDraftFileReferences((current) =>
      current.filter((reference) => reference.id !== id || reference.kind !== "directory")),
    applyEditorDraft,
    snapshotReferences,
    draftSnapshot,
    draftRevision: readComposerDraftRevision,
    clearDraftForKey,
    restoreDraftForKey,
  };
}

function createFileReferenceFromSnapshot(
  fileReference: ComposerDraftSnapshot["fileReferences"][number],
  sessionId: string,
): ComposerFileReference {
  return createFileReference(
    fileReference.path,
    fileReference.name,
    sessionId,
    fileReference,
  );
}
