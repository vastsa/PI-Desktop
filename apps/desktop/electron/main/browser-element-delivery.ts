import { unlink } from "node:fs/promises";
import { MessageChannelMain, type BrowserWindow } from "electron";
import { IPC, parseBrowserElementAttachment, type BrowserElementAttachment, type ComposerPastedFile } from "@pi-desktop/shared";
import { saveComposerPasteFiles } from "./composer-paste";

async function discard(file: ComposerPastedFile) {
  try {
    await unlink(file.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Browser element scratch cleanup failed");
  }
}

export async function deliverBrowserElement(
  window: BrowserWindow | null,
  attachment: BrowserElementAttachment,
  signal: AbortSignal,
  dataDir: string,
  canCommit: () => boolean,
  save = saveComposerPasteFiles,
): Promise<boolean> {
  if (!window || window.isDestroyed() || signal.aborted || !parseBrowserElementAttachment(attachment)) return false;
  const contents = window.webContents;
  if (contents.isDestroyed() || contents.isLoadingMainFrame()) return false;
  const { port1, port2 } = new MessageChannelMain();
  const expiresAt = Date.now() + 10_000;
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    let saving = false;
    let granted: ComposerPastedFile | undefined;
    const finish = (added: boolean, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      contents.removeListener("destroyed", lost);
      contents.removeListener("did-navigate", lost);
      contents.removeListener("render-process-gone", lost);
      port1.removeAllListeners();
      if (!added) port1.postMessage(false);
      port1.close();
      if (error) reject(error);
      else resolve(added);
    };
    const cancel = () => { if (!granted) finish(false); };
    const lost = () => {
      if (!settled && granted) void discard(granted);
      finish(false);
    };
    let timer = setTimeout(() => finish(false), 10_000);
    signal.addEventListener("abort", cancel, { once: true });
    contents.once("destroyed", lost);
    contents.once("did-navigate", lost);
    contents.once("render-process-gone", lost);
    port1.once("close", lost);
    port1.on("message", async ({ data }) => {
      if (settled) return;
      if (typeof data === "boolean") {
        if (!data && granted) void discard(granted);
        finish(data && !!granted);
        return;
      }
      if (saving || typeof data !== "string" || !/^[^/\\\0]{1,128}\.html$/.test(data)) return finish(false);
      saving = true;
      let file: ComposerPastedFile | undefined;
      try {
        [file] = await save(dataDir, attachment.sessionId, [{
          name: data, mimeType: "text/html", data: new TextEncoder().encode(attachment.markup).buffer,
        }]);
        if (!file || settled || signal.aborted || Date.now() >= expiresAt || contents.isLoadingMainFrame() || !canCommit()) {
          if (file) await discard(file);
          return finish(false);
        }
        granted = file;
        clearTimeout(timer);
        timer = setTimeout(() => finish(false), 10_000);
        port1.postMessage({ file, expiresAt: Date.now() + 9_000 });
      } catch (error) {
        if (file) await discard(file);
        finish(false, error);
      }
    });
    port1.start();
    try {
      contents.postMessage(IPC.event.composerBrowserElement, { attachment, expiresAt }, [port2]);
    } catch (error) {
      port2.close();
      finish(false, error);
    }
  });
}
