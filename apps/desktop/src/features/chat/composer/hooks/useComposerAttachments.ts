import {
  useEffect,
  useState,
  useRef,
  type ClipboardEvent,
  type DragEvent as ReactDragEvent,
} from "react";
import type { TFunction } from "i18next";
import { COMPOSER_FILE_DRAG_TYPE, FILE_LINES_CLIPBOARD_TYPE, MAX_FILE_LINE_REFERENCES, browserElementFileName, parseFileLineReference, parseSessionLinks, sessionLinkSpans, type BrowserElementAttachment, type FileLineReference } from "@pi-desktop/shared";
import { forgetReferenceInput } from "../../../../lib/composer-reference-input";
import { materializeDraftSession, useAppStore } from "../../../../stores/app-store";
import { api } from "../../../../lib/api";
import {
  draftFileReference,
  isDraftAttachmentPath,
  readComposerDraft,
  readComposerDraftRevision,
  writeComposerDraft,
} from "../../../../lib/composer-draft-cache";
import {
  composerDropItems,
  hasComposerFileDrag,
  hasComposerReferenceDrag,
  type ComposerDropItem,
} from "../../../../lib/composer-drop";
import {
  clipboardFiles,
  createFileReference,
  editorSelectionRange,
  formatDroppedDirectoryPath,
  insertClipboardText,
  nextChipToken,
  normalizeClipboardLineEndings,
  preferClipboardText,
  readEditorValue,
  type ComposerFileReference,
} from "../editor";
import type { ComposerDraftController } from "./useComposerDraft";
import { copyChipSelection, pasteChipSelection } from "../chip-clipboard";
import { normalizeProjectPath } from "../../../../lib/sidebar-session-groups";
import { onComposerBrowserElement, type SaveBrowserElement } from "../browser-element-attachment";

function retainedDraftFiles(sessionId: string, references: readonly { path: string }[]) {
  return sessionId ? undefined : references.map(item => item.path).filter(isDraftAttachmentPath);
}

type UseComposerAttachmentsOptions = {
  invalidateComposerTransforms: () => void;
  inputBlocked: boolean;
  attachmentsAllowed?: boolean;
  activeSessionId: string | null | undefined;
  draftKey: string;
  largePasteThreshold: number;
  /** False when the agent cannot read local scratch files (remote workspaces). */
  largePasteAsFile?: boolean;
  t: TFunction;
  draft: Pick<
    ComposerDraftController,
    | "ref"
    | "valueRef"
    | "fileReferencesRef"
    | "applyEditorDraft"
    | "snapshotReferences"
    | "commitEditorDom"
  >;
};

export type ComposerAttachmentsController = {
  pasting: boolean;
  dropTargetActive: boolean;
  setDropTargetActive: (active: boolean) => void;
  droppedDirectories: ComposerDropItem[];
  pickAndAttach: () => Promise<void>;
  copySelection: (event: ClipboardEvent<HTMLDivElement>) => void;
  pasteClipboardFiles: (event: ClipboardEvent<HTMLDivElement>) => void;
  attachDroppedItems: (items: ComposerDropItem[]) => Promise<void>;
  onComposerDragEnter: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDragOver: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDragLeave: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDrop: (event: ReactDragEvent<HTMLDivElement>) => void;
  openDroppedFolderAsProject: () => Promise<void>;
  insertDroppedDirectoryPaths: () => void;
  dismissDroppedDirectories: () => void;
};

/**
 * Coordinate native file import, clipboard persistence, and folder drops.
 * This keeps asynchronous attachment work out of the composer container while
 * preserving the existing session-owned draft handoff rules.
 */
export function useComposerAttachments({
  invalidateComposerTransforms,
  inputBlocked,
  attachmentsAllowed = true,
  activeSessionId,
  draftKey,
  largePasteThreshold,
  largePasteAsFile = true,
  t,
  draft,
}: UseComposerAttachmentsOptions): ComposerAttachmentsController {
  const [pasting, setPasting] = useState(false);
  const pickerInFlight = useRef(false);
  const [dropTargetActive, setDropTargetActive] = useState(false);
  const [droppedDirectories, setDroppedDirectories] = useState<ComposerDropItem[]>([]);
  const isInputBlocked = inputBlocked || pasting || !attachmentsAllowed;
  const pluginDropTarget = useRef({ activeSessionId, draftKey, isInputBlocked, largePasteAsFile });
  pluginDropTarget.current = { activeSessionId, draftKey, isInputBlocked, largePasteAsFile };

  const snapshotReferences = (sourceSessionId: string) =>
    draft.snapshotReferences(sourceSessionId);

  const addFileLineReference = (reference: FileLineReference, editor: HTMLDivElement) => {
    const state = useAppStore.getState();
    if (isInputBlocked || state.activeSessionId !== activeSessionId || !state.activeProjectPath ||
        normalizeProjectPath(reference.workspace) !== normalizeProjectPath(state.activeProjectPath)) return false;
    const owner = activeSessionId ?? "";
    const previous = snapshotReferences(owner);
    if (previous.some(item => item.path === reference.path && item.lineRange?.start === reference.start && item.lineRange.end === reference.end)) return true;
    if (previous.filter(item => item.lineRange).length >= MAX_FILE_LINE_REFERENCES) {
      state.showToast(t("chat.fileLineReferenceLimit", { count: MAX_FILE_LINE_REFERENCES }), { variant: "error" });
      return false;
    }
    const { start, end } = editorSelectionRange(editor);
    const source = readEditorValue(editor);
    const token = nextChipToken();
    const chip = createFileReference(reference.path, undefined, owner, {
      kind: "file",
      lineRange: { start: reference.start, end: reference.end },
      token,
    });
    const text = source.slice(0, start) + token + source.slice(end);
    const references = [...previous.map(item => createFileReference(item.path, item.name, owner, item)), chip];
    writeComposerDraft(draftKey, { text, fileReferences: references.map(draftFileReference) }, state.activeProjectPath);
    draft.applyEditorDraft(text, references, start + token.length);
    return true;
  };
  const fileLineInput = useRef({ activeSessionId, draft, addFileLineReference });
  fileLineInput.current = { activeSessionId, draft, addFileLineReference };
  useEffect(() => api.onComposerFileLines(({ sessionId, reference }) => {
    const current = fileLineInput.current;
    const editor = current.draft.ref.current;
    if (editor && sessionId === current.activeSessionId && current.addFileLineReference(reference, editor)) editor.focus();
  }), []);

  const pickAndAttach = async () => {
    // The ref closes the gap before React re-renders the disabled button.
    if (pickerInFlight.current || isInputBlocked) return;
    pickerInFlight.current = true;
    setPasting(true);
    try {
      // The picker accepts regular files; the importer classifies images from
      // MIME/extension metadata after selection.
      const project = useAppStore.getState().workspace?.path;
      const result = await api.pickFiles();
      if (result.canceled || !result.token) return;
      if (useAppStore.getState().activeSessionId !== activeSessionId || project !== useAppStore.getState().workspace?.path) return;

      const editor = draft.ref.current;
      const sourceValue = editor ? readEditorValue(editor) : draft.valueRef.current;
      const { start: selectionStart, end: selectionEnd } = editor
        ? editorSelectionRange(editor)
        : { start: sourceValue.length, end: sourceValue.length };
      const sourceSessionId = activeSessionId;
      const sourceDraftKey = draftKey;
      const previousReferences = snapshotReferences(sourceSessionId ?? "");
      const sessionId = sourceSessionId ?? "";
      const imported = await api.importFiles(sessionId, result.token, false, retainedDraftFiles(sessionId, previousReferences));
      if (!sessionId && (useAppStore.getState().activeSessionId || project !== useAppStore.getState().workspace?.path)) return;
      const chips = imported.files.map((file) => {
        const token = nextChipToken();
        return {
          token,
          reference: createFileReference(file.path, file.name, sessionId, {
            kind: file.kind,
            mimeType: file.mimeType,
            token,
          }),
        };
      });
      if (!chips.length) return;
      const inserted = chips.map((chip) => chip.token).join("");
      const nextText =
        sourceValue.slice(0, selectionStart) +
        inserted +
        sourceValue.slice(selectionEnd);
      const nextReferences = [
        ...previousReferences.map((reference) =>
          createFileReference(reference.path, reference.name, sessionId, reference),
        ),
        ...chips.map((chip) => chip.reference),
      ];
      writeComposerDraft(sourceDraftKey, {
        text: nextText,
        fileReferences: [
          ...previousReferences,
          ...chips.map((chip) => draftFileReference(chip.reference)),
        ],
      });
      const currentSessionId = useAppStore.getState().activeSessionId;
      if ((currentSessionId ?? "") === sessionId) {
        draft.applyEditorDraft(nextText, nextReferences, selectionStart + inserted.length);
      }
      showToast(t, "chat.filesAttached", { count: chips.length }, "success");
    } catch (error) {
      showErrorToast(error);
    } finally {
      pickerInFlight.current = false;
      setPasting(false);
    }
  };

  /** The chip label for one referenced conversation. */
  const sessionChipName = (id: string) => {
    const title = (
      useAppStore.getState().sessions.find((session) => session.id === id)?.title ?? ""
    ).trim();
    return `${t("chat.sessionReference")} · ${title || id.slice(0, 8)}`;
  };

  /**
   * A pasted `pi-desktop://session/<id>` link becomes the same inline chip as
   * any other attachment; the prompt still carries the link text.
   */
  const pasteSessionLinks = (text: string) => {
    const editor = draft.ref.current;
    const sourceValue = editor ? readEditorValue(editor) : draft.valueRef.current;
    const { start: selectionStart, end: selectionEnd } = editor
      ? editorSelectionRange(editor)
      : { start: sourceValue.length, end: sourceValue.length };
    const ownerSessionId = activeSessionId ?? "";
    const previousReferences = snapshotReferences(ownerSessionId);
    const sessionReferences: ComposerFileReference[] = [];
    let pasted = text;
    for (const span of [...sessionLinkSpans(text)].reverse()) {
      const token = nextChipToken();
      pasted = pasted.slice(0, span.start) + token + pasted.slice(span.end);
      sessionReferences.unshift(
        createFileReference(span.id, sessionChipName(span.id), ownerSessionId, {
          kind: "session",
          token,
        }),
      );
    }
    if (!sessionReferences.length) return;
    const nextText = sourceValue.slice(0, selectionStart) + pasted + sourceValue.slice(selectionEnd);
    const nextReferences = [
      ...previousReferences.map((reference) =>
        createFileReference(reference.path, reference.name, ownerSessionId, reference),
      ),
      ...sessionReferences,
    ];
    writeComposerDraft(ownerSessionId || draftKey, {
      text: nextText,
      fileReferences: [
        ...previousReferences,
        ...sessionReferences.map((reference) => draftFileReference(reference)),
      ],
    });
    draft.applyEditorDraft(nextText, nextReferences, selectionStart + pasted.length);
  };

  const copied = useRef<ReturnType<typeof copyChipSelection>>(null);
  useEffect(() => {
    copied.current = null;
    const editor = draft.ref.current;
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.workspace?.path !== previous.workspace?.path || state.activeProjectPath !== previous.activeProjectPath ||
          state.activeSessionId !== previous.activeSessionId) copied.current = null;
    });
    return () => {
      forgetReferenceInput(editor);
      unsubscribe();
    };
  }, [draftKey]);

  const copySelection = (event: ClipboardEvent<HTMLDivElement>) => {
    const editor = event.currentTarget;
    const { start, end } = editorSelectionRange(editor);
    if (start === end) return;
    const references = draft.fileReferencesRef.current.filter(item => item.sessionId === (activeSessionId ?? ""));
    copied.current = copyChipSelection(event.clipboardData, readEditorValue(editor).slice(start, end), references);
    if (copied.current) event.preventDefault();
  };

  const pasteClipboardFiles = async (event: ClipboardEvent<HTMLDivElement>) => {
    if (!attachmentsAllowed) {
      event.preventDefault();
      if (inputBlocked) return;
      const text = event.clipboardData.getData("text/plain");
      if (!text) return;
      if (!insertClipboardText(event.currentTarget, text)) {
        const current = draft.ref.current ? readEditorValue(draft.ref.current) : draft.valueRef.current;
        const { start, end } = editorSelectionRange(event.currentTarget);
        const inserted = normalizeClipboardLineEndings(text);
        const next = current.slice(0, start) + inserted + current.slice(end);
        const references = draft.fileReferencesRef.current.filter((reference) =>
          reference.sessionId !== (activeSessionId ?? "") || !reference.token || next.includes(reference.token),
        );
        draft.applyEditorDraft(next, references, start + inserted.length);
      }
      return;
    }
    if (isInputBlocked) return;
    if (copied.current && useAppStore.getState().activeSessionId === activeSessionId) {
      const editor = event.currentTarget;
      const pasted = pasteChipSelection(event.clipboardData, copied.current, readEditorValue(editor),
        draft.fileReferencesRef.current, editorSelectionRange(editor));
      if (pasted) {
        event.preventDefault();
        draft.applyEditorDraft(pasted.text, pasted.references, pasted.caret);
        return;
      }
    }
    const fileLines = event.clipboardData.getData(FILE_LINES_CLIPBOARD_TYPE);
    if (fileLines && fileLines.length <= 9000) {
      let reference: FileLineReference | undefined;
      try { reference = parseFileLineReference(JSON.parse(fileLines)); } catch { /* Plain text remains available. */ }
      if (reference && addFileLineReference(reference, event.currentTarget)) {
        event.preventDefault();
        return;
      }
    }
    const text = event.clipboardData.getData("text/plain");
    const pastedFiles = clipboardFiles(event.clipboardData);
    const preferText = preferClipboardText(text, pastedFiles, api.getDroppedFilePath);
    const files = preferText
      ? []
      : pastedFiles;
    const hasNativeFileTypes = event.clipboardData.types?.includes("Files");
    const nativeFilePaste = !preferText && (hasNativeFileTypes || !text);
    const screenshotPaste = files.length > 0 && files.every(file =>
      file.type.toLowerCase().startsWith("image/") && !api.getDroppedFilePath(file),
    );
    const textLength = Array.from(text).length;
    // A remote-workspace agent cannot read local scratch, so oversized text
    // stays inline exactly like a remote session paste.
    const isLargeTextPaste = largePasteAsFile && !files.length && textLength > largePasteThreshold;
    if (isLargeTextPaste || files.length || nativeFilePaste) {
      event.preventDefault();
      const editor = event.currentTarget;
      let { start: selectionStart, end: selectionEnd } = editorSelectionRange(editor);
      let sourceValue = readEditorValue(editor);
      const sourceSessionId = activeSessionId;
      const sourceDraftKey = draftKey;
      const sourceWorkspacePath = useAppStore.getState().workspace?.path ?? "";
      let previousReferences = snapshotReferences(sourceSessionId ?? "");
      const sourceRevision = readComposerDraftRevision(sourceDraftKey);
      setPasting(true);
      try {
        // 合成截图已有字节，无需启动系统目录探测进程；磁盘文件仍走原路径。
        const native = !isLargeTextPaste && !screenshotPaste ? await api.readClipboardDirectories() : null;
        if (!native && !files.length && !isLargeTextPaste) {
          if (hasNativeFileTypes) throw new Error(t("chat.directoryPasteUnavailable"));
          return;
        }
        const payload = native ? [] : files.length
          ? await Promise.all(
              files.map(async (file) => ({
                name: file.name || undefined,
                mimeType: file.type || undefined,
                data: await file.arrayBuffer(),
              })),
            )
          : (() => {
              const bytes = new TextEncoder().encode(text);
              return [
                {
                  name: `pasted-text-${crypto.randomUUID().slice(0, 8)}.txt`,
                  mimeType: "text/plain",
                  recordHistory: true,
                  data: bytes.buffer.slice(
                    bytes.byteOffset,
                    bytes.byteOffset + bytes.byteLength,
                  ) as ArrayBuffer,
                },
              ];
            })();
        if (!sourceSessionId) {
          const current = useAppStore.getState();
          if (current.activeSessionId || (current.workspace?.path ?? "") !== sourceWorkspacePath) return;
        }
        const sessionId = sourceSessionId ?? "";
        const retain = retainedDraftFiles(sessionId, previousReferences);

        let result;
        if (native) {
          const imported = native.token ? await api.importFiles(sessionId, native.token, true, retain) : { files: [] };
          let index = 0;
          result = { files: native.items.map(item => item.kind === "directory"
            ? { path: item.path, name: item.name, kind: "directory" as const, mimeType: undefined, size: undefined, localReference: undefined }
            : imported.files[index++]) };
        } else {
          result = await api.pasteFiles(sessionId, payload, retain);
        }
        if (!sessionId && (useAppStore.getState().activeSessionId || (useAppStore.getState().workspace?.path ?? "") !== sourceWorkspacePath)) return;
        if (readComposerDraftRevision(sourceDraftKey) !== sourceRevision) {
          if (useAppStore.getState().activeSessionId === sourceSessionId) {
            sourceValue = readEditorValue(editor);
            const selection = editorSelectionRange(editor);
            selectionStart = selection.start;
            selectionEnd = selection.end;
            previousReferences = snapshotReferences(sourceSessionId ?? "");
          } else {
            const latest = readComposerDraft(sourceDraftKey);
            sourceValue = latest?.text ?? sourceValue;
            selectionStart = selectionEnd = sourceValue.length;
            previousReferences = latest?.fileReferences ?? previousReferences;
          }
        }
        if (native && sourceSessionId && !useAppStore.getState().sessions.some(session => session.id === sourceSessionId)) return;
        const chips = result.files.map((file) => {
          const token = file.kind === "directory" ? undefined : nextChipToken();
          return {
            token,
            reference: createFileReference(file.path, file.name, sessionId, {
              kind: file.kind,
              mimeType: file.mimeType,
              size: file.size,
              localReference: file.localReference,
              token,
            }),
          };
        });
        const inserted = chips.map((chip) => chip.token).join("");
        const nextText =
          inserted
            ? sourceValue.slice(0, selectionStart) + inserted + sourceValue.slice(selectionEnd)
            : sourceValue;
        const nextReferences = [
          ...previousReferences.map((reference) =>
            createFileReference(reference.path, reference.name, sessionId, reference),
          ),
          ...chips.map((chip) => chip.reference),
        ];
        writeComposerDraft(sourceDraftKey, {
          text: nextText,
          fileReferences: [
            ...previousReferences,
            ...chips.map((chip) => draftFileReference(chip.reference)),
          ],
        });
        const currentSessionId = useAppStore.getState().activeSessionId;
        if ((currentSessionId ?? "") === sessionId) {
          draft.applyEditorDraft(nextText, nextReferences, selectionStart + inserted.length);
        }
        if (!native) showToast(
          t,
          files.length ? "chat.filesPasted" : "chat.largeTextPasted",
          files.length
            ? { count: result.files.length }
            : { name: result.files[0]?.name ?? "pasted-text" },
          "success",
        );
      } catch (error) {
        showErrorToast(error);
      } finally {
        setPasting(false);
      }
      return;
    }

    const sessionIds = parseSessionLinks(text);
    if (sessionIds.length) {
      event.preventDefault();
      void api.recordClipboardPaste(text).catch(() => undefined);
      pasteSessionLinks(text);
      return;
    }

    // Small text paste is kept plain so rich HTML never enters the draft.
    event.preventDefault();
    if (!text) return;
    void api.recordClipboardPaste(text).catch(() => undefined);
    if (!insertClipboardText(event.currentTarget, text)) {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      range.deleteContents();
      range.insertNode(
        document.createTextNode(normalizeClipboardLineEndings(text)),
      );
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      draft.commitEditorDom?.();
    }
  };

  const attachDroppedItems = async (items: ComposerDropItem[]) => {
    if (isInputBlocked || items.length === 0) return;
    const editor = draft.ref.current;
    const sourceValue = editor ? readEditorValue(editor) : draft.valueRef.current;
    const { start: selectionStart, end: selectionEnd } = editor
      ? editorSelectionRange(editor)
      : { start: sourceValue.length, end: sourceValue.length };
    const sourceSessionId = activeSessionId;
    const sourceDraftKey = draftKey;
    const previousReferences = snapshotReferences(sourceSessionId ?? "");
    const fileItems = items.filter((item) => !item.isDirectory);
    setPasting(true);
    try {
      const sessionId = sourceSessionId ?? "";
      const project = useAppStore.getState().workspace?.path;

      const pasted = fileItems.length
        ? await api
            .pasteFiles(
              sessionId,
              await Promise.all(
                fileItems.map(async ({ file }) => ({
                  name: file.name || undefined,
                  mimeType: file.type || undefined,
                  data: await file.arrayBuffer(),
                })),
              ),
              retainedDraftFiles(sessionId, previousReferences),
            )
            .then((result) => result.files)
        : [];
      if (!sessionId && (useAppStore.getState().activeSessionId || project !== useAppStore.getState().workspace?.path)) return;
      const chips = pasted.map((file) => {
        const token = nextChipToken();
        return {
          token,
          reference: createFileReference(file.path, file.name, sessionId ?? "", {
            kind: file.kind,
            mimeType: file.mimeType,
            token,
          }),
        };
      });
      let fileIndex = 0;
      const inserted = items
        .map((item) => {
          if (item.isDirectory) return item.path ? formatDroppedDirectoryPath(item.path) : "";
          const chip = chips[fileIndex];
          fileIndex += 1;
          return chip?.token ?? "";
        })
        .filter(Boolean)
        .join(" ");
      if (!inserted) return;

      const nextText =
        sourceValue.slice(0, selectionStart) +
        inserted +
        sourceValue.slice(selectionEnd);
      const ownerSessionId = sessionId ?? "";
      const nextReferences = [
        ...previousReferences.map((reference) =>
          createFileReference(reference.path, reference.name, ownerSessionId, reference),
        ),
        ...chips.map((chip) => chip.reference),
      ];
      const targetKey = sessionId || sourceDraftKey;
      writeComposerDraft(targetKey, {
        text: nextText,
        fileReferences: [
          ...previousReferences,
          ...chips.map((chip) => draftFileReference(chip.reference)),
        ],
      });
      const currentSessionId = useAppStore.getState().activeSessionId;
      if ((currentSessionId ?? "") === sessionId) {
        draft.applyEditorDraft(nextText, nextReferences, selectionStart + inserted.length);
      }
      if (chips.length) showToast(t, "chat.filesAttached", { count: chips.length }, "success");
    } catch (error) {
      showErrorToast(error);
    } finally {
      setPasting(false);
    }
  };

  const attachPluginFile = async (dragToken: string) => {
    const editor = draft.ref.current;
    const projectPath = useAppStore.getState().activeProjectPath;
    if (!activeSessionId || !editor || !projectPath || !dragToken) return;
    const isCurrent = () => {
      const state = useAppStore.getState();
      const target = pluginDropTarget.current;
      return draft.ref.current === editor && target.activeSessionId === activeSessionId &&
        target.draftKey === draftKey && !target.isInputBlocked &&
        state.activeSessionId === activeSessionId && state.activeProjectPath === projectPath;
    };
    if (!isCurrent()) return;
    try {
      const file = await api.dropPluginFile(activeSessionId, dragToken);
      if (!file || !isCurrent()) return;
      const caret = editorSelectionRange(editor).end;
      const source = readEditorValue(editor);
      const token = nextChipToken();
      const text = source.slice(0, caret) + token + source.slice(caret);
      const references = [
        ...snapshotReferences(activeSessionId).map(item => createFileReference(item.path, item.name, activeSessionId, item)),
        createFileReference(file.path, file.name, activeSessionId, { ...file, token }),
      ];
      writeComposerDraft(draftKey, { text, fileReferences: references.map(draftFileReference) }, projectPath);
      draft.applyEditorDraft(text, references, caret + token.length);
      editor.focus();
    } catch (error) {
      if (isCurrent()) showErrorToast(error);
    }
  };

  /** A Browser element added from the work panel becomes an HTML file card at the caret (#2393). */
  const attachBrowserElement = async ({ sessionId }: BrowserElementAttachment, save: SaveBrowserElement) => {
    const editor = draft.ref.current;
    const state = useAppStore.getState();
    if (!editor || sessionId !== activeSessionId || state.activeSessionId !== sessionId) return false;
    if (isInputBlocked || !largePasteAsFile) {
      state.showToast(t("chat.browserElementUnavailable"), { variant: "error" });
      return false;
    }
    const projectPath = state.activeProjectPath;
    const revision = readComposerDraftRevision(draftKey);
    const isCurrent = () => {
      const target = pluginDropTarget.current;
      const current = useAppStore.getState();
      return !target.isInputBlocked && target.largePasteAsFile && readComposerDraftRevision(draftKey) === revision &&
        draft.ref.current === editor && target.activeSessionId === sessionId && target.draftKey === draftKey &&
        current.activeSessionId === sessionId && current.activeProjectPath === projectPath;
    };
    try {
      const name = browserElementFileName(t("chat.browserElementFileLabel"), new Date());
      const file = await save(name);
      if (!file || !isCurrent()) return false;
      const caret = editorSelectionRange(editor).end;
      const source = readEditorValue(editor);
      const token = nextChipToken();
      const references = [
        ...snapshotReferences(sessionId).map(item => createFileReference(item.path, item.name, sessionId, item)),
        createFileReference(file.path, file.name, sessionId, { ...file, token }),
      ];
      const value = source.slice(0, caret) + token + source.slice(caret);
      invalidateComposerTransforms();
      writeComposerDraft(draftKey, { text: value, fileReferences: references.map(draftFileReference) }, projectPath ?? undefined);
      draft.applyEditorDraft(value, references, caret + token.length);
      editor.focus();
      return true;
    } catch (error) {
      if (isCurrent()) showErrorToast(error);
      return false;
    }
  };
  const browserElementInput = useRef(attachBrowserElement);
  browserElementInput.current = attachBrowserElement;
  useEffect(() => onComposerBrowserElement((attachment, save) => browserElementInput.current(attachment, save)), []);

  const onComposerDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerReferenceDrag(event.dataTransfer) && !hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDropTargetActive(!isInputBlocked);
  };

  const onComposerDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerReferenceDrag(event.dataTransfer) && !hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    if (isInputBlocked) {
      event.dataTransfer.dropEffect = "none";
      setDropTargetActive(false);
      return;
    }
    event.dataTransfer.dropEffect = "copy";
  };

  const onComposerDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) return;
    setDropTargetActive(false);
  };

  const openDroppedFolderAsProject = async () => {
    const directories = droppedDirectories;
    setDroppedDirectories([]);
    try {
      for (const directory of directories) {
        if (directory.path) await useAppStore.getState().activateProject(directory.path);
      }
    } catch (error) {
      showErrorToast(error);
    }
  };

  const insertDroppedDirectoryPaths = () => {
    const directories = droppedDirectories;
    setDroppedDirectories([]);
    if (directories.length) void attachDroppedItems(directories);
  };

  const onComposerDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    if (hasComposerReferenceDrag(event.dataTransfer)) {
      event.preventDefault();
      setDropTargetActive(false);
      if (!isInputBlocked && event.nativeEvent.isTrusted) {
        void attachPluginFile(event.dataTransfer.getData(COMPOSER_FILE_DRAG_TYPE));
      }
      return;
    }
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDropTargetActive(false);
    if (isInputBlocked) return;
    const items = composerDropItems(event.dataTransfer, api.getDroppedFilePath);
    const directories = items.filter((item) => item.isDirectory);
    const files = items.filter((item) => !item.isDirectory);
    // A folder drop needs an explicit choice: open as project or reference it.
    if (directories.length) setDroppedDirectories(directories);
    if (files.length) void attachDroppedItems(files);
  };

  return {
    pasting,
    dropTargetActive,
    setDropTargetActive,
    droppedDirectories,
    pickAndAttach,
    copySelection,
    pasteClipboardFiles,
    attachDroppedItems,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    openDroppedFolderAsProject,
    insertDroppedDirectoryPaths,
    dismissDroppedDirectories: () => setDroppedDirectories([]),
  };
}


function showToast(
  t: TFunction,
  key: string,
  options: Record<string, unknown>,
  variant: "success" | "info",
): void {
  useAppStore.getState().showToast(t(key, options), { variant });
}

function showErrorToast(error: unknown): void {
  useAppStore
    .getState()
    .showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
}
