import { ipcRenderer } from "electron";
import { IPC } from "@pi-desktop/shared/protocol";
import type { ComposerPastedFile } from "@pi-desktop/shared";

type Handler = (attachment: unknown, save: (name: string) => Promise<ComposerPastedFile | null>) => Promise<boolean>;
let handler: Handler | undefined;

ipcRenderer.on(IPC.event.composerBrowserElement, async (event, message: unknown) => {
  const port = event.ports[0];
  if (!port) return;
  const listener = handler;
  let accepted = false;
  try {
    if (!listener || !message || typeof message !== "object") return;
    const { attachment, expiresAt } = message as Record<string, unknown>;
    if (typeof expiresAt !== "number") return;
    const current = () => handler === listener && Date.now() < expiresAt;
    const save = (name: string) => new Promise<ComposerPastedFile | null>(resolve => {
      if (!current()) return resolve(null);
      port.onmessage = ({ data }) => resolve(data && handler === listener && Date.now() < data.expiresAt ? data.file : null);
      port.postMessage(name);
    });
    if (current()) accepted = await listener(attachment, save);
  } catch (error) {
    console.warn("Browser element delivery failed", error instanceof Error ? error.name : "unknown");
  } finally {
    port.postMessage(accepted === true);
    port.close();
  }
});

export function onBrowserElement(listener: Handler) {
  handler = listener;
  return () => { if (handler === listener) handler = undefined; };
}
