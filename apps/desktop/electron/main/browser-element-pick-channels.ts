import type { BrowserElementAttachment } from "@pi-desktop/shared";
import { BROWSER_PLUGIN_ID } from "./browser-host";
import { formatPickedElement, type ElementPickResult } from "./browser-element-picker";

/**
 * Host-owned panel channels behind the Browser chrome's element picker
 * (#2393). They are answered before plugin-runtime and only for the bundled
 * `pi.browser` chrome; any other plugin's call falls through unchanged.
 * Clicking an element is the user's choice to reference it, so a completed
 * pick goes straight to the Composer. The markup stays in Main and never
 * round-trips through the view.
 */
export const BROWSER_PICK_ELEMENT_CHANNEL = "browser.pickElement";
export const BROWSER_CANCEL_ELEMENT_PICK_CHANNEL = "browser.cancelElementPick";

export type BrowserElementPickHost = {
  pickElement(sessionId?: string, tabId?: string): Promise<ElementPickResult>;
  cancelElementPick(): void;
  getContext(): { sessionId?: string; tabId?: string };
};

export type BrowserElementPickOutcome = { status: "added" } | { status: "cancelled" };

/** Same rule as the chrome's other `browser.*` calls: both ids, or neither. */
function chromeContext(payload: unknown): { sessionId?: string; tabId?: string } {
  const { sessionId, tabId } = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  return typeof sessionId === "string" && typeof tabId === "string" ? { sessionId, tabId } : {};
}

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export type BrowserElementPickChannelDeps = {
  host: () => BrowserElementPickHost;
  /** The chrome's live `browser.cdp` grant, same gate as its other `browser.*` calls. */
  canUseBrowser: () => boolean;
  /** Relay to the main window's Composer and focus it. */
  publish: (attachment: BrowserElementAttachment) => void;
};

export function createBrowserElementPickChannels({ host, canUseBrowser, publish }: BrowserElementPickChannelDeps) {
  const pickAndAdd = async (payload: unknown): Promise<BrowserElementPickOutcome> => {
    if (!canUseBrowser()) throw failure("PERMISSION_DENIED", "The Browser plugin lacks the browser.cdp permission.");
    const context = chromeContext(payload);
    const result = await host().pickElement(context.sessionId, context.tabId);
    if (result.status !== "picked") return { status: "cancelled" };
    // A tab or session switch cancels the pick, so the visible page still
    // belongs to the conversation the user picked in.
    const { sessionId } = host().getContext();
    if (!sessionId || (context.sessionId && context.sessionId !== sessionId)) {
      throw failure("UNAVAILABLE", "The Browser page no longer belongs to this conversation. Pick the element again.");
    }
    publish({ sessionId, markup: formatPickedElement(result.element) });
    return { status: "added" };
  };

  return {
    /** Answer a host-owned picker channel, or undefined when it is not one. */
    invoke(pluginId: string, channel: string, payload: unknown): Promise<unknown> | undefined {
      if (pluginId !== BROWSER_PLUGIN_ID) return undefined;
      switch (channel) {
        case BROWSER_PICK_ELEMENT_CHANNEL:
          return pickAndAdd(payload);
        case BROWSER_CANCEL_ELEMENT_PICK_CHANNEL:
          host().cancelElementPick();
          return Promise.resolve({ ok: true });
        default:
          return undefined;
      }
    },
  };
}
