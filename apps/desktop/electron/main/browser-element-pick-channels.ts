import { randomUUID } from "node:crypto";
import { BROWSER_PLUGIN_ID } from "./browser-host";
import { formatPickedElement, type ElementPickResult } from "./browser-element-picker";

/**
 * Host-owned panel channels behind the Browser chrome's element picker
 * (#2393). They are answered before plugin-runtime and only for the bundled
 * `pi.browser` chrome; any other plugin's call falls through unchanged.
 * The picked markup stays in Main: the chrome receives a summary and asks
 * the host to copy, so the page content never round-trips through the view
 * and the plugin needs no clipboard permission.
 */
export const BROWSER_PICK_ELEMENT_CHANNEL = "browser.pickElement";
export const BROWSER_CANCEL_ELEMENT_PICK_CHANNEL = "browser.cancelElementPick";
export const BROWSER_COPY_PICKED_ELEMENT_CHANNEL = "browser.copyPickedElement";

export type BrowserElementPickHost = {
  pickElement(sessionId?: string, tabId?: string): Promise<ElementPickResult>;
  cancelElementPick(): void;
};

export type BrowserElementPickSummary =
  | {
      status: "picked";
      pickId: string;
      tagName: string;
      selector: string;
      role?: string;
      name?: string;
      characters: number;
      truncated: boolean;
    }
  | { status: "cancelled" };

function payloadRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
}

/** Same rule as the chrome's other `browser.*` calls: both ids, or neither. */
function chromeContext(payload: unknown): { sessionId?: string; tabId?: string } {
  const { sessionId, tabId } = payloadRecord(payload);
  return typeof sessionId === "string" && typeof tabId === "string" ? { sessionId, tabId } : {};
}

export type BrowserElementPickChannelDeps = {
  host: () => BrowserElementPickHost;
  /** The chrome's live `browser.cdp` grant, same gate as its other `browser.*` calls. */
  canUseBrowser: () => boolean;
  writeClipboard: (text: string) => void | Promise<void>;
};

export function createBrowserElementPickChannels({ host, canUseBrowser, writeClipboard }: BrowserElementPickChannelDeps) {
  // Only the latest pick can be copied; a new pick or a cancel drops it.
  let latest: { id: string; text: string } | null = null;

  const assertGranted = () => {
    if (!canUseBrowser()) {
      throw Object.assign(new Error("The Browser plugin lacks the browser.cdp permission."), { code: "PERMISSION_DENIED" });
    }
  };

  const pick = async (payload: unknown): Promise<BrowserElementPickSummary> => {
    latest = null;
    assertGranted();
    const context = chromeContext(payload);
    const result = await host().pickElement(context.sessionId, context.tabId);
    if (result.status !== "picked") return { status: "cancelled" };
    const { element } = result;
    const text = formatPickedElement(element);
    const id = randomUUID();
    latest = { id, text };
    return {
      status: "picked",
      pickId: id,
      tagName: element.tagName,
      selector: element.selector,
      ...(element.role ? { role: element.role } : {}),
      ...(element.name ? { name: element.name } : {}),
      characters: text.length,
      truncated: element.truncated,
    };
  };

  const copy = async (payload: unknown): Promise<{ ok: true; characters: number }> => {
    assertGranted();
    const { pickId } = payloadRecord(payload);
    const current = latest;
    if (!current || typeof pickId !== "string" || current.id !== pickId) {
      throw Object.assign(new Error("The picked element is no longer available. Pick it again."), {
        code: "NOT_FOUND",
      });
    }
    await writeClipboard(current.text);
    return { ok: true, characters: current.text.length };
  };

  return {
    /** Answer a host-owned picker channel, or undefined when it is not one. */
    invoke(pluginId: string, channel: string, payload: unknown): Promise<unknown> | undefined {
      if (pluginId !== BROWSER_PLUGIN_ID) return undefined;
      switch (channel) {
        case BROWSER_PICK_ELEMENT_CHANNEL:
          return pick(payload);
        case BROWSER_CANCEL_ELEMENT_PICK_CHANNEL:
          latest = null;
          host().cancelElementPick();
          return Promise.resolve({ ok: true });
        case BROWSER_COPY_PICKED_ELEMENT_CHANNEL:
          return copy(payload);
        default:
          return undefined;
      }
    },
  };
}
