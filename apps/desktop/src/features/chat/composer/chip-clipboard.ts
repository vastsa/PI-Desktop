import { composerMentionText, composerTokenSeparator, fileLineLabel, MAX_FILE_LINE_REFERENCES } from "@pi-desktop/shared";
import {
  createFileReference,
  nextChipToken,
  type ComposerFileReference,
} from "./editor";

const CHIP_CLIPBOARD_TYPE = "application/x-pi-desktop-composer-selection";
export const CHIP_PASTE_LINE_LIMIT = "line-reference-limit";

export function copyChipSelection(
  clipboard: DataTransfer,
  text: string,
  references: ComposerFileReference[],
) {
  const characters = new Set(text);
  const selected = new Map<string, ComposerFileReference>();
  for (const reference of references) {
    if (reference.token && characters.has(reference.token)) {
      selected.set(reference.token, reference);
    }
  }
  if (!selected.size) return null;
  const input = Array.from(text);
  let plain = "";
  for (const [index, character] of input.entries()) {
    const reference = selected.get(character);
    const skill = reference?.kind === "skill" ? composerMentionText(reference) : undefined;
    if (skill) {
      plain += composerTokenSeparator(plain.at(-1)) +
        skill +
        composerTokenSeparator(input[index + 1]);
    } else {
      plain += reference?.lineRange
        ? fileLineLabel(reference.name, reference.lineRange)
        : reference?.name ?? character;
    }
  }
  const key = crypto.randomUUID();
  clipboard.setData("text/plain", plain);
  clipboard.setData(CHIP_CLIPBOARD_TYPE, key);
  return { key, plain, text, selected };
}

export function pasteChipSelection(
  clipboard: DataTransfer,
  copied: ReturnType<typeof copyChipSelection>,
  text: string,
  current: ComposerFileReference[],
  { start, end }: { start: number; end: number },
) {
  if (
    !copied ||
    clipboard.getData(CHIP_CLIPBOARD_TYPE) !== copied.key ||
    clipboard.getData("text/plain").replace(/\r\n?/g, "\n") !== copied.plain
  ) {
    return null;
  }

  const before = text.slice(0, start);
  const after = text.slice(end);
  const references = current.filter(
    (reference) => !reference.token || before.includes(reference.token),
  );
  const used = new Set(text + copied.text);
  let inserted = "";
  for (const character of copied.text) {
    const reference = copied.selected.get(character);
    if (!reference) {
      inserted += character;
      continue;
    }
    let token = nextChipToken();
    const first = token;
    while (used.has(token)) {
      token = nextChipToken();
      if (token === first) return null;
    }
    used.add(token);
    references.push(
      createFileReference(reference.path, reference.name, reference.sessionId, {
        ...reference,
        token,
      }),
    );
    inserted += token;
  }
  for (const reference of current) {
    if (
      reference.token &&
      after.includes(reference.token) &&
      !before.includes(reference.token)
    ) {
      references.push(reference);
    }
  }
  if (
    references.filter((reference) => reference.lineRange).length >
    MAX_FILE_LINE_REFERENCES
  ) {
    return CHIP_PASTE_LINE_LIMIT;
  }
  return {
    text: before + inserted + after,
    references,
    caret: start + inserted.length,
  };
}
