import { explicitSessionTargets, MAX_SESSION_LINKS_PER_MESSAGE, serializeInlineComposerFileReferences } from "@pi-desktop/shared";
import type { ComposerDraftSnapshot } from "./composer-smart-stop";

// The editor can contain plugin substitutions and restored history. Observe only
// native input, never the whole buffer as proof of who supplied a target.
type Evidence = { targets: Set<string>; tail: string; end: number };
const editors = new WeakMap<HTMLElement, Evidence>();
const submissions = new WeakMap<object, string[]>();

export function forgetReferenceInput(editor: HTMLElement | null) {
  if (editor) editors.delete(editor);
}

export function recordReferenceInput(editor: HTMLElement, event: InputEvent | ClipboardEvent, caret: number) {
  if (!event.isTrusted) return;
  const paste = "clipboardData" in event;
  const text = paste ? event.clipboardData?.getData("text/plain") : event.inputType === "insertText" ? event.data : null;
  const state = editors.get(editor) ?? { targets: new Set<string>(), tail: "", end: -1 };
  if (!text) {
    state.tail = "";
    if (!editor.textContent) editors.delete(editor);
    return;
  }
  // Only join consecutive keystrokes; never complete an injected prefix.
  const chunk = !paste && state.end === caret - text.length ? state.tail + text : text;
  state.end = paste ? -1 : caret;
  state.tail = paste ? "" : chunk.slice(-96);
  const ids = explicitSessionTargets(chunk);
  for (const id of ids) {
    if (!paste && id.length !== 36) continue;
    if (state.targets.size >= MAX_SESSION_LINKS_PER_MESSAGE) break;
    state.targets.add(id);
  }
  if (state.tail || state.targets.size) editors.set(editor, state);
}

/** Bind evidence to this exact snapshot only, never its history/cache copies. */
export function captureReferenceInput(editor: HTMLElement | null, draft: ComposerDraftSnapshot) {
  if (!editor) return;
  const state = editors.get(editor);
  editors.delete(editor);
  if (!state?.targets.size) return;
  const text = serializeInlineComposerFileReferences(draft.text, draft.fileReferences.filter(ref => !ref.plugin));
  const targets = explicitSessionTargets(text).filter(id => state.targets.has(id));
  if (targets.length) submissions.set(draft, targets);
}

export function referenceInputFor(draft?: object) {
  const targets = draft && submissions.get(draft);
  return targets ? { composerInputTargets: targets } : {};
}
