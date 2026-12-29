import type { BrowserElementAttachment } from "@pi-desktop/shared";
import { BROWSER_PLUGIN_ID } from "./browser-host";
import type { AcceptPick } from "./browser-element-pick-session";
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
  pickElement(sessionId: string, tabId: string, accept: AcceptPick, report: (ready: boolean) => void): Promise<ElementPickResult>;
  cancelElementPick(): void;
  getContext(): { sessionId?: string; tabId?: string };
};

export type BrowserElementPickOutcome = { status: "added" } | { status: "cancelled" };

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export type BrowserElementPickChannelDeps = {
  host: () => BrowserElementPickHost;
  /** The chrome's live `browser.cdp` grant, same gate as its other `browser.*` calls. */
  canUseBrowser: (senderId: number) => boolean;
  report: (request: number, ready: boolean) => void;
  /** Relay to the main window's Composer and focus it. */
  publish: (attachment: BrowserElementAttachment, signal: AbortSignal, current: () => boolean) => Promise<boolean>;
};

export function createBrowserElementPickChannels({ host, canUseBrowser, report, publish }: BrowserElementPickChannelDeps) {
  let active: { senderId: number; request: number } | undefined;
  const handle = async (channel: string, payload: unknown, senderId?: number) => {
    if (senderId === undefined || !canUseBrowser(senderId)) {
      throw failure("PERMISSION_DENIED", "Element picking requires the visible built-in Browser.");
    }
    const { request, sessionId, tabId } = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    if (typeof request !== "number" || !Number.isSafeInteger(request) || request < 1) {
      throw failure("INVALID_ARGUMENT", "Missing Browser pick identity.");
    }
    if (channel === BROWSER_CANCEL_ELEMENT_PICK_CHANNEL) {
      if (active?.senderId === senderId && active.request === request) host().cancelElementPick();
      return { ok: true };
    }
    const current = () => {
      const page = host().getContext();
      return page.sessionId === sessionId && page.tabId === tabId && canUseBrowser(senderId);
    };
    if (typeof sessionId !== "string" || !sessionId || typeof tabId !== "string" || !tabId || !current()) {
      throw failure("UNAVAILABLE", "The Browser page is no longer visible.");
    }
    const owner = { senderId, request };
    active = owner;
    try {
      const result = await host().pickElement(sessionId, tabId, async (element, signal) => {
        if (active !== owner || !current() || signal.aborted ||
            !await publish({ sessionId, markup: formatPickedElement(element) }, signal, () => active === owner && current())) {
          throw failure("UNAVAILABLE", "The Composer could not accept this element.");
        }
      }, ready => {
        if (active === owner && current()) report(request, ready);
      });
      return { status: result.status === "picked" ? "added" : "cancelled" } satisfies BrowserElementPickOutcome;
    } finally {
      if (active === owner) active = undefined;
    }
  };

  return {
    /** Answer a host-owned picker channel, or undefined when it is not one. */
    invoke(pluginId: string, channel: string, payload: unknown, senderId?: number): Promise<unknown> | undefined {
      if (pluginId !== BROWSER_PLUGIN_ID) return undefined;
      if (channel !== BROWSER_PICK_ELEMENT_CHANNEL && channel !== BROWSER_CANCEL_ELEMENT_PICK_CHANNEL) return undefined;
      return handle(channel, payload, senderId);
    },
  };
}
