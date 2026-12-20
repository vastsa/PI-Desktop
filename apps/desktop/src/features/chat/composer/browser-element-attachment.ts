import { IPC, parseBrowserElementAttachment, type BrowserElementAttachment } from "@pi-desktop/shared";

/**
 * Picked Browser elements the user sends from the work panel (#2393). Main
 * relays them fire-and-forget; a malformed message is dropped here.
 */
export function onComposerBrowserElement(listener: (attachment: BrowserElementAttachment) => void): () => void {
  return window.piDesktop?.on?.(IPC.event.composerBrowserElement, (payload) => {
    const attachment = parseBrowserElementAttachment(payload);
    if (attachment) listener(attachment);
  }) ?? (() => {});
}
