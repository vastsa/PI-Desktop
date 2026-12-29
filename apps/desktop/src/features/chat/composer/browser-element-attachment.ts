import { parseBrowserElementAttachment, type BrowserElementAttachment, type ComposerPastedFile } from "@pi-desktop/shared";

export type SaveBrowserElement = (name: string) => Promise<ComposerPastedFile | null>;

export function onComposerBrowserElement(
  listener: (attachment: BrowserElementAttachment, save: SaveBrowserElement) => Promise<boolean>,
): () => void {
  return window.piDesktop?.onBrowserElement?.(async (payload, save) => {
    const attachment = parseBrowserElementAttachment(payload);
    return attachment ? listener(attachment, save) : false;
  }) ?? (() => {});
}
