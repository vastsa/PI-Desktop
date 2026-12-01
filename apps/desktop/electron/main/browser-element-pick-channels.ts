import { randomUUID } from "node:crypto";
import { MAX_BROWSER_ELEMENT_NOTE_CHARS, type BrowserElementAttachment } from "@pi-desktop/shared";
import { BROWSER_PLUGIN_ID } from "./browser-host";
import { formatPickedElement, type ElementPickResult, type PickedElement } from "./browser-element-picker";

/**
 * Host-owned panel channels behind the Browser chrome's element picker
 * (#2393). They are answered before plugin-runtime and only for the bundled
 * `pi.browser` chrome; any other plugin's call falls through unchanged.
 * The picked markup stays in Main: the chrome receives a summary and asks
 * the host to copy it or send it to the Composer, so the page content never
 * round-trips through the view and the plugin needs no clipboard permission.
 */
export const BROWSER_PICK_ELEMENT_CHANNEL = "browser.pickElement";
export const BROWSER_CANCEL_ELEMENT_PICK_CHANNEL = "browser.cancelElementPick";
export const BROWSER_COPY_PICKED_ELEMENT_CHANNEL = "browser.copyPickedElement";
export const BROWSER_SEND_PICKED_ELEMENT_CHANNEL = "browser.sendPickedElement";

export type BrowserElementPickHost = {
  pickElement(sessionId?: string, tabId?: string): Promise<ElementPickResult>;
  cancelElementPick(): void;
  getContext(): { sessionId?: string; tabId?: string };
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

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** The optional note: line endings normalized, trimmed, and bounded. */
function noteOf(payload: unknown): string {
  const { note } = payloadRecord(payload);
  if (note === undefined) return "";
  if (typeof note !== "string") throw failure("INVALID_ARGUMENT", "The note must be text.");
  const text = note.replace(/\r\n?/g, "\n").trim();
  if (text.length > MAX_BROWSER_ELEMENT_NOTE_CHARS) {
    throw failure("INVALID_ARGUMENT", `The note is longer than ${MAX_BROWSER_ELEMENT_NOTE_CHARS} characters.`);
  }
  return text;
}

export type BrowserElementPickChannelDeps = {
  host: () => BrowserElementPickHost;
  /** The chrome's live `browser.cdp` grant, same gate as its other `browser.*` calls. */
  canUseBrowser: () => boolean;
  writeClipboard: (text: string) => void | Promise<void>;
  /** Give keyboard focus to the chrome view that asked, so its note takes typing. */
  focusView: (senderId: number) => void;
  /** Relay to the main window's Composer and focus it. */
  publish: (attachment: BrowserElementAttachment) => void;
};

export function createBrowserElementPickChannels({
  host, canUseBrowser, writeClipboard, focusView, publish,
}: BrowserElementPickChannelDeps) {
  // Only the latest pick can be copied or sent; a new pick or a cancel drops it.
  let latest: { id: string; element: PickedElement; sessionId?: string } | null = null;

  const assertGranted = () => {
    if (!canUseBrowser()) throw failure("PERMISSION_DENIED", "The Browser plugin lacks the browser.cdp permission.");
  };

  const requireLatest = (payload: unknown) => {
    const { pickId } = payloadRecord(payload);
    const current = latest;
    if (!current || typeof pickId !== "string" || current.id !== pickId) {
      throw failure("NOT_FOUND", "The picked element is no longer available. Pick it again.");
    }
    return current;
  };

  const pick = async (payload: unknown, senderId?: number): Promise<BrowserElementPickSummary> => {
    latest = null;
    assertGranted();
    const context = chromeContext(payload);
    const result = await host().pickElement(context.sessionId, context.tabId);
    if (result.status !== "picked") return { status: "cancelled" };
    const { element } = result;
    const id = randomUUID();
    // A switch cancels the pick, so the page is still the visible one here.
    latest = { id, element, sessionId: host().getContext().sessionId };
    // The selecting click focused the page; the note is typed in the chrome.
    if (senderId !== undefined) focusView(senderId);
    return {
      status: "picked",
      pickId: id,
      tagName: element.tagName,
      selector: element.selector,
      ...(element.role ? { role: element.role } : {}),
      ...(element.name ? { name: element.name } : {}),
      characters: formatPickedElement(element).length,
      truncated: element.truncated,
    };
  };

  const copy = async (payload: unknown): Promise<{ ok: true; characters: number }> => {
    assertGranted();
    const current = requireLatest(payload);
    const text = formatPickedElement(current.element, noteOf(payload));
    await writeClipboard(text);
    return { ok: true, characters: text.length };
  };

  const send = async (payload: unknown): Promise<{ ok: true }> => {
    assertGranted();
    const current = requireLatest(payload);
    const note = noteOf(payload);
    const { sessionId } = current;
    if (!sessionId || host().getContext().sessionId !== sessionId) {
      throw failure("UNAVAILABLE", "The Browser page no longer belongs to this conversation. Pick the element again.");
    }
    publish({ sessionId, markup: formatPickedElement(current.element), note });
    return { ok: true };
  };

  return {
    /** Answer a host-owned picker channel, or undefined when it is not one. */
    invoke(pluginId: string, channel: string, payload: unknown, senderId?: number): Promise<unknown> | undefined {
      if (pluginId !== BROWSER_PLUGIN_ID) return undefined;
      switch (channel) {
        case BROWSER_PICK_ELEMENT_CHANNEL:
          return pick(payload, senderId);
        case BROWSER_CANCEL_ELEMENT_PICK_CHANNEL:
          latest = null;
          host().cancelElementPick();
          return Promise.resolve({ ok: true });
        case BROWSER_COPY_PICKED_ELEMENT_CHANNEL:
          return copy(payload);
        case BROWSER_SEND_PICKED_ELEMENT_CHANNEL:
          return send(payload);
        default:
          return undefined;
      }
    },
  };
}
