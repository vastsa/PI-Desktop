/** A page of the Host as pictures and input: the embedded browser's and a plugin's work alike. */
import { createHash } from "node:crypto";

import { RacpError } from "@pi-desktop/agent-host";
import type { RacpBrowserInput, RacpBrowserKey } from "@pi-desktop/shared";

export type PageCdp = (method: string, params: object) => Promise<unknown>;

const KEY_CODES: Record<RacpBrowserKey, number> = {
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
};

/** The page as it looks now; without `picture` when it still looks like the one tagged `after`. */
export async function capturePage(cdp: PageCdp, after: string | undefined, shrink: (jpeg: Buffer) => Buffer): Promise<{ tag?: string; picture?: { mimeType: string; data: string } }> {
  const { data } = await cdp("Page.captureScreenshot", { format: "jpeg", quality: 60 }) as { data?: string };
  if (!data) return {};
  const tag = createHash("sha256").update(data).digest("hex").slice(0, 16);
  if (tag === after) return { tag };
  return { tag, picture: { mimeType: "image/jpeg", data: shrink(Buffer.from(data, "base64")).toString("base64") } };
}

/** Trusted input, as the user's own hand would make it. */
export async function sendPageInput(cdp: PageCdp, input: RacpBrowserInput): Promise<void> {
  if (input.type === "text") return void await cdp("Input.insertText", { text: input.text });
  if (input.type === "key") {
    const key = { key: input.key, code: input.key, windowsVirtualKeyCode: KEY_CODES[input.key] };
    await cdp("Input.dispatchKeyEvent", { type: input.key === "Enter" ? "keyDown" : "rawKeyDown", ...key, ...(input.key === "Enter" ? { text: "\r" } : {}) });
    return void await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  }
  const { result } = await cdp("Runtime.evaluate", { expression: "[innerWidth, innerHeight]", returnByValue: true }) as { result?: { value?: unknown } };
  const [width, height] = Array.isArray(result?.value) ? result.value.map(Number) : [];
  if (!(width! > 0) || !(height! > 0)) throw new RacpError("CONFLICT", "the page has no size");
  const at = { x: Math.min(input.x * width!, width! - 1), y: Math.min(input.y * height!, height! - 1) };
  if (input.type === "scroll") {
    return void await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", ...at, deltaX: input.dx * width!, deltaY: input.dy * height! });
  }
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...at, button: "none", buttons: 0 });
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...at, button: "left", buttons: 1, clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...at, button: "left", buttons: 0, clickCount: 1 });
}
