import { editorIndexAt, editorSelectionRange, readEditorValue, setEditorCaret } from "./editor";

type DeletionSnapshot = { expected: string; breaks: Set<HTMLBRElement> };

// execCommand("delete") can emit input without beforeinput. Give the guard
// the same evidence it gets from a keyboard deletion, only during that edit.
const commandDeletions = new WeakMap<HTMLElement, DeletionSnapshot>();

export function deleteComposerSelection(editor: HTMLElement): void {
  const { start, end } = editorSelectionRange(editor);
  const value = readEditorValue(editor);
  commandDeletions.set(editor, {
    expected: value.slice(0, start) + value.slice(end),
    breaks: new Set(editor.querySelectorAll("br")),
  });
  try {
    editor.ownerDocument.execCommand("delete");
  } finally {
    commandDeletions.delete(editor);
  }
}

/**
 * Preserve native deletion/undo; remove only a proven extra Chromium placeholder.
 * With `onInsertLineBreak` the editor also owns the end-of-draft break: Chromium
 * adds a second, layout-only newline after the caret there, which reaches the
 * draft as one empty line too many. Mid-draft Shift+Enter needs no replacement.
 */
export function installComposerDeletionGuard(
  editor: HTMLElement,
  onInsertLineBreak?: (atEnd: boolean) => void,
): () => void {
  // Chromium reuses its original BR node on redo. Remember only nodes proven
  // spurious, never a string pattern that could also be an intentional newline.
  const placeholders = new WeakSet<HTMLBRElement>();
  // macOS selects the text that Backspace restores on undo. Track only a
  // terminal break erased from a collapsed caret, not an explicit selection.
  const erasedTailBreaks = new WeakSet<HTMLBRElement>();
  let snapshot: DeletionSnapshot | null = null;
  const atDraftEnd = () => editorSelectionRange(editor).end === readEditorValue(editor).length;
  const beforeInput = (event: InputEvent) => {
    snapshot = null;
    if (event.isComposing) return;
    if (onInsertLineBreak && event.cancelable &&
        (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph")) {
      const selection = editor.ownerDocument.getSelection();
      if (!selection?.rangeCount || !editor.contains(selection.anchorNode) || !editor.contains(selection.focusNode)) return;
      const atEnd = atDraftEnd();
      // Mid-draft Shift+Enter is already an undoable LF. Plain Enter would
      // create DIV boundaries that cannot be represented by draft offsets.
      if (atEnd || event.inputType === "insertParagraph") {
        event.preventDefault();
        onInsertLineBreak(atEnd);
      }
      return;
    }
    if (!event.inputType.startsWith("delete")) return;
    const range = event.getTargetRanges()[0];
    if (!range || !editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return;
    const before = readEditorValue(editor);
    const start = editorIndexAt(editor, range.startContainer, range.startOffset);
    const end = editorIndexAt(editor, range.endContainer, range.endOffset);
    const br = range.startContainer.childNodes[range.startOffset];
    if (br instanceof HTMLBRElement) {
      if (event.inputType === "deleteContentBackward" && editor.ownerDocument.getSelection()?.isCollapsed &&
          end === before.length && start === end - 1 && before.endsWith("\n")) {
        erasedTailBreaks.add(br);
      } else {
        erasedTailBreaks.delete(br);
      }
    }
    snapshot = {
      expected: before.slice(0, start) + before.slice(end),
      breaks: new Set(editor.querySelectorAll("br")),
    };
  };
  const input = (event: Event) => {
    const deletion = snapshot ?? commandDeletions.get(editor);
    snapshot = null;
    if (event instanceof InputEvent && event.inputType === "historyUndo") {
      const selection = editor.ownerDocument.getSelection();
      if (selection?.rangeCount && !selection.isCollapsed) {
        const range = selection.getRangeAt(0);
        const br = range.startContainer.childNodes[range.startOffset];
        if (range.startContainer === range.endContainer && range.endOffset === range.startOffset + 1 &&
            br instanceof HTMLBRElement && erasedTailBreaks.has(br)) selection.collapseToEnd();
      }
      return;
    }
    if (event instanceof InputEvent && event.inputType === "historyRedo") {
      for (const br of editor.querySelectorAll("br")) {
        if (placeholders.has(br)) br.remove();
      }
      return;
    }
    if (!(event instanceof InputEvent) || !deletion || event.isComposing || !event.inputType.startsWith("delete")) return;
    const current = readEditorValue(editor);
    if (current === deletion.expected) return;
    for (const br of editor.querySelectorAll("br")) {
      if (deletion.breaks.has(br) || !br.parentNode) continue;
      const index = editorIndexAt(editor, br.parentNode, Array.from(br.parentNode.childNodes).indexOf(br));
      if (current.slice(0, index) + current.slice(index + 1) !== deletion.expected) continue;
      const caret = editorSelectionRange(editor).start;
      placeholders.add(br);
      br.remove();
      setEditorCaret(editor, caret > index ? caret - 1 : caret);
      break;
    }
  };
  // Native beforeinput includes deletion target ranges; React's synthetic
  // beforeinput does not consistently expose deletion events. Capture input
  // before React serializes the DOM into the draft.
  editor.addEventListener("beforeinput", beforeInput);
  editor.addEventListener("input", input, true);
  return () => {
    snapshot = null;
    editor.removeEventListener("beforeinput", beforeInput);
    editor.removeEventListener("input", input, true);
  };
}
