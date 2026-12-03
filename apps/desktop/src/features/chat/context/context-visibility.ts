export type RevealSnapshot = {
  fileKeys: readonly string[];
  pluginKeys: ReadonlyMap<string, readonly string[]>;
  fileRevision: string;
  hintedGroups: readonly { pluginId: string; id: string }[];
};

export const cardGroupKey = (pluginId: string, id: string) => JSON.stringify([pluginId, id]);

export function hasNewContext(previous: RevealSnapshot, next: RevealSnapshot): boolean {
  if (next.fileRevision !== previous.fileRevision && next.fileKeys.some(key => !previous.fileKeys.includes(key))) return true;
  return next.hintedGroups.some(({ pluginId, id }) => {
    const key = cardGroupKey(pluginId, id);
    const previousItems = previous.pluginKeys.get(key) ?? [];
    return next.pluginKeys.get(key)?.some(item => !previousItems.includes(item));
  });
}

export function canAutoRevealContext(doc: Document): boolean {
  return !doc.hidden && doc.hasFocus() &&
    !doc.activeElement?.closest('input, textarea, [contenteditable="true"], [role="textbox"]') &&
    !doc.querySelector('[aria-modal="true"]:not([hidden]), dialog[open]');
}
