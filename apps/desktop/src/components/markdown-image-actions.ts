import { copyImageDataUrlToClipboard } from "../lib/image-clipboard";
import { imageDownloadName } from "../lib/image-download-name";
import { useAppStore } from "../stores/app-store";

/** Copies the shown bytes of a Markdown image and reports the result. */
export async function copyMarkdownImage(dataUrl: string, t: (key: string) => string) {
  const { showToast } = useAppStore.getState();
  try {
    await copyImageDataUrlToClipboard(dataUrl);
    showToast(t("chat.copied"));
  } catch {
    showToast(t("chat.copyFailed"), { variant: "error" });
  }
}

/** Saves the shown bytes under the referenced file's own name. */
export function downloadMarkdownImage(dataUrl: string, reference: string) {
  const link = document.createElement("a");
  link.href = dataUrl;
  link.download = imageDownloadName(reference);
  link.click();
}
