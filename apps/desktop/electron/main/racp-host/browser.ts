/** The embedded browser as pictures and input for the owner's devices (ADR racp-embedded-browser). */
import { createHash } from "node:crypto";

import { RacpError } from "@pi-desktop/agent-host";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import type { BrowserState, RacpBrowserFrame, RacpBrowserInput, RacpBrowserKey } from "@pi-desktop/shared";
import type { BrowserHost } from "../browser-host";
import type { LocalSessions } from "./conversations";

export type RemoteBrowser = Pick<BrowserHost, "getPages" | "navigate" | "openTab" | "action" | "cdpCommand">;
type Page = { sessionId: string; tabId: string };

const KEY_CODES: Record<RacpBrowserKey, number> = {
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
};
const unavailable = (error: unknown) => (error as { code?: unknown } | null)?.code === "UNAVAILABLE";

export function createBrowserOperations({ browser, sessions: { local }, shrink }: {
  browser: RemoteBrowser; sessions: LocalSessions;
  /** Makes a high-density JPEG small enough for a phone's link. */
  shrink(jpeg: Buffer): Buffer;
}) {
  const stateOf = ({ sessionId, tabId }: Page): BrowserState => {
    const state = browser.getPages(sessionId).find((page) => page.tabId === tabId);
    if (!state) throw new RacpError("NOT_FOUND", "the browser tab is closed");
    return state;
  };
  /** The browser reports a disabled plugin and an unloaded page with a code of its own. */
  const reach = async <T>(work: () => Promise<T> | T): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (unavailable(error)) throw new RacpError("CONFLICT", (error as Error).message);
      throw error;
    }
  };

  async function frame({ after, ...page }: Page & { after?: string }): Promise<RacpBrowserFrame> {
    const state = stateOf(page);
    if (!state.url || state.loadError) return { state };
    let shot: { data?: string };
    try {
      shot = await browser.cdpCommand("Page.captureScreenshot", { format: "jpeg", quality: 60 }, page.sessionId, page.tabId) as { data?: string };
    } catch (error) {
      if (unavailable(error)) return { state: stateOf(page) };
      throw error;
    }
    if (!shot.data) return { state };
    const tag = createHash("sha256").update(shot.data).digest("hex").slice(0, 16);
    const now = stateOf(page);
    if (tag === after) return { state: now, tag };
    return { state: now, tag, picture: { mimeType: "image/jpeg", data: shrink(Buffer.from(shot.data, "base64")).toString("base64") } };
  }

  async function send({ sessionId, tabId }: Page, input: RacpBrowserInput): Promise<void> {
    const cdp = (method: string, params: object) => browser.cdpCommand(method, params, sessionId, tabId);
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

  return {
    "browser/getPages": local(async ({ sessionId }: { sessionId: string }) => ({ pages: browser.getPages(sessionId) })),
    "browser/getFrame": local(frame),
    "browser/navigate": local(({ sessionId, tabId, url }: { sessionId: string; tabId?: string; url: string }) => reach(async () => {
      if (tabId === undefined) return browser.openTab({ url }, sessionId);
      stateOf({ sessionId, tabId });
      return { tabId, state: await browser.navigate({ url }, sessionId, tabId) };
    })),
    "browser/action": local(({ action, ...page }) => reach(() => {
      stateOf(page);
      browser.action(action, page.sessionId, page.tabId);
      return { ok: true };
    })),
    "browser/input": local(({ input, ...page }: Page & { input: RacpBrowserInput }) => reach(async () => {
      stateOf(page);
      await send(page, input);
      return { ok: true };
    })),
  } satisfies RacpAdminAccess;
}
