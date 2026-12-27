export type ScrollRect = Pick<DOMRect, "top" | "bottom">;

export type ScrollElement = {
  clientHeight: number;
  scrollTop: number;
  getBoundingClientRect: () => ScrollRect;
};

export type CaretRange = {
  getBoundingClientRect: () => ScrollRect;
};

/** Keep a programmatically placed caret visible inside a bounded editor. */
export function scrollEditorCaretIntoView(el: ScrollElement, range: CaretRange): void {
  if (el.clientHeight <= 0) return;
  const caret = range.getBoundingClientRect();
  const editor = el.getBoundingClientRect();
  if (caret.top < editor.top) {
    el.scrollTop -= editor.top - caret.top;
  } else if (caret.bottom > editor.bottom) {
    el.scrollTop += caret.bottom - editor.bottom;
  }
}
