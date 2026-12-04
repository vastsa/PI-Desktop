import { composerMentionText, composerTokenSeparator } from "@pi-desktop/shared";
import type { ClipboardEvent } from "react";
import { deleteComposerSelection } from "./native-deletion";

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
    segment.setEndBefore(skills[0]);
    text = readSegment();
    for (const [index, skill] of skills.entries()) {
      const command = composerMentionText({ kind: "skill", path: skill.dataset.skill! });
      segment.setStartAfter(skill);
      const next = skills[index + 1];
      if (next) segment.setEndBefore(next);
      else segment.setEnd(selected.endContainer, selected.endOffset);
      const following = readSegment();
      text += composerTokenSeparator(text.at(-1)) + command + composerTokenSeparator(following[0]) + following;
    }
  } finally {
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  }
  event.clipboardData.setData("text/plain", text);
  event.preventDefault();
  if (event.type === "cut" && editor.isContentEditable) deleteComposerSelection(editor);
}
