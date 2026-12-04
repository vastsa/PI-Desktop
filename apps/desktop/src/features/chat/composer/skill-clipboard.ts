import type { ClipboardEvent } from "react";

/** Copy the command behind a Skill chip; Chromium serializes everything around it. */
export function copyComposerSkills(event: ClipboardEvent<HTMLDivElement>): void {
  const editor = event.currentTarget;
  const selection = editor.ownerDocument.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed || !selection.anchorNode || !selection.focusNode) return;
  const selected = selection.getRangeAt(0);
  if (!editor.contains(selected.commonAncestorContainer)) return;
  const skills = Array.from(editor.querySelectorAll<HTMLElement>(".composer-chip[data-skill]"))
    .filter((chip) => selected.intersectsNode(chip));
  if (!skills.length) return;

  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  const segment = selected.cloneRange();
  const readSegment = () => {
    selection.removeAllRanges();
    selection.addRange(segment);
    return selection.toString();
  };
  let text = "";
  try {
    for (const skill of skills) {
      segment.setEndBefore(skill);
      text += readSegment() + skill.title;
      segment.setStartAfter(skill);
    }
    segment.setEnd(selected.endContainer, selected.endOffset);
    text += readSegment();
  } finally {
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  }
  event.clipboardData.setData("text/plain", text);
  event.preventDefault();
  if (event.type === "cut" && editor.isContentEditable) editor.ownerDocument.execCommand("delete");
}
