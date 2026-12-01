import type { WebContents } from "electron";

/**
 * User-driven element picking on a Browser guest page (#2393).
 *
 * The picker drives Chromium's own inspect mode over CDP (`Overlay`), so the
 * hover highlight is drawn by the browser and no script is injected into the
 * page while the user is choosing. Once the user clicks, the chosen node is
 * serialized once in the page and validated here: page output is untrusted
 * data and only bounded strings leave this module.
 */

/** Characters of serialized HTML kept for one picked element. */
export const MAX_PICKED_HTML_CHARS = 100_000;
const MAX_ATTRIBUTE_CHARS = 2_048;
const MAX_SELECTOR_CHARS = 2_048;
// A data: or blob-heavy URL must not dwarf the markup it introduces.
const MAX_URL_CHARS = 2_048;
const MAX_LABEL_CHARS = 200;
const PICK_OBJECT_GROUP = "pi-browser-element-pick";

export type PickedElement = {
  url: string;
  title: string;
  tagName: string;
  selector: string;
  /** Accessibility role and name, matching what `browser_snapshot` prints. */
  role?: string;
  name?: string;
  html: string;
  truncated: boolean;
};

export type ElementPickResult =
  | { status: "picked"; element: PickedElement }
  | { status: "cancelled" };

export type ElementPickSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

const CANCELLED: ElementPickResult = { status: "cancelled" };

const HIGHLIGHT_CONFIG = {
  showInfo: true,
  showStyles: false,
  showAccessibilityInfo: true,
  contentColor: { r: 111, g: 168, b: 220, a: 0.45 },
  paddingColor: { r: 147, g: 196, b: 125, a: 0.4 },
  borderColor: { r: 255, g: 229, b: 153, a: 0.6 },
  marginColor: { r: 246, g: 178, b: 107, a: 0.4 },
};

/**
 * Runs in the page with `this` bound to the picked node. Strips scripts and
 * inline handlers, redacts credential-shaped input values, caps long
 * attribute values and the total markup, and builds a CSS selector path
 * (`>>>` crosses an open shadow root).
 */
export const SERIALIZE_PICKED_ELEMENT = `function () {
  const MAX_HTML = ${MAX_PICKED_HTML_CHARS};
  const MAX_ATTRIBUTE = ${MAX_ATTRIBUTE_CHARS};
  const SENSITIVE_AUTOCOMPLETE = /(^|\\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\\s|$)/i;
  const element = this && this.nodeType === 1 ? this : this && this.parentElement;
  if (!element) return null;
  const segment = (node) => {
    const tag = node.localName;
    if (node.id) return tag + "#" + CSS.escape(node.id);
    const parent = node.parentElement;
    if (!parent) return tag;
    let index = 0;
    let count = 0;
    for (const sibling of parent.children) {
      if (sibling.localName !== tag) continue;
      count += 1;
      if (sibling === node) index = count;
    }
    return count > 1 ? tag + ":nth-of-type(" + index + ")" : tag;
  };
  const pathWithin = (node) => {
    const parts = [];
    for (let current = node; current && parts.length < 12; current = current.parentElement) {
      parts.unshift(segment(current));
      if (current.id) break;
    }
    return parts.join(" > ");
  };
  let selector = pathWithin(element);
  let root = element.getRootNode();
  for (let hops = 0; root instanceof ShadowRoot && hops < 4; hops += 1) {
    selector = pathWithin(root.host) + " >>> " + selector;
    root = root.host.getRootNode();
  }
  const clone = element.cloneNode(true);
  if (clone.localName === "script") clone.textContent = "";
  for (const script of clone.querySelectorAll("script")) script.remove();
  for (const node of [clone, ...clone.querySelectorAll("*")]) {
    for (const attribute of [...node.attributes]) {
      try {
        if (attribute.name.toLowerCase().startsWith("on")) {
          node.removeAttribute(attribute.name);
        } else if (attribute.value.length > MAX_ATTRIBUTE) {
          node.setAttribute(attribute.name, attribute.value.slice(0, MAX_ATTRIBUTE) + "…");
        }
      } catch {
        node.removeAttribute(attribute.name);
      }
    }
    if (node.localName === "input" && node.hasAttribute("value")) {
      const type = (node.getAttribute("type") || "").toLowerCase();
      if (type === "password" || type === "hidden" || SENSITIVE_AUTOCOMPLETE.test(node.getAttribute("autocomplete") || "")) {
        node.setAttribute("value", "[redacted]");
      }
    }
  }
  const html = clone.outerHTML;
  return { tagName: element.localName, selector, html: html.slice(0, MAX_HTML), length: html.length };
}`;

function errorWithCode(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function boundedLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 1)}…` : text;
}

/** Validate the page's serializer output; anything off-shape is rejected. */
export function toPickedElement(
  raw: unknown,
  page: { url: string; title: string },
  ax: { role?: string; name?: string } = {},
): PickedElement | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const { tagName, selector, html, length } = record;
  if (typeof tagName !== "string" || !/^[a-z][a-z0-9-]{0,63}$/i.test(tagName)) return null;
  if (typeof selector !== "string" || typeof html !== "string" || !html) return null;
  const kept = html.slice(0, MAX_PICKED_HTML_CHARS);
  const total = typeof length === "number" && Number.isFinite(length) ? length : html.length;
  const role = boundedLabel(ax.role);
  const name = boundedLabel(ax.name);
  return {
    url: page.url.length > MAX_URL_CHARS ? `${page.url.slice(0, MAX_URL_CHARS - 1)}…` : page.url,
    title: boundedLabel(page.title) ?? "",
    tagName: tagName.toLowerCase(),
    selector: selector.slice(0, MAX_SELECTOR_CHARS),
    ...(role ? { role } : {}),
    ...(name ? { name } : {}),
    html: kept,
    truncated: total > kept.length,
  };
}

function commentSafe(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/-(?=-)/g, "- ");
}

/**
 * Text for a picked element: a context header, then its markup. The user's
 * note keeps its line breaks; like every header value it cannot end the
 * comment early.
 */
export function formatPickedElement(element: PickedElement, note = ""): string {
  const header = [
    "Picked element",
    `URL: ${commentSafe(element.url)}`,
    ...(element.title ? [`Title: ${commentSafe(element.title)}`] : []),
    `Selector: ${commentSafe(element.selector)}`,
    ...(element.role
      ? [`Accessibility: ${commentSafe(element.role)}${element.name ? ` "${commentSafe(element.name)}"` : ""}`]
      : []),
    ...(note ? [`Note: ${note.replace(/\r\n?/g, "\n").replace(/-(?=-)/g, "- ")}`] : []),
  ];
  const truncation = element.truncated
    ? `\n<!-- Markup truncated to the first ${MAX_PICKED_HTML_CHARS} characters. -->`
    : "";
  return `<!-- ${header.join("\n")} -->\n${element.html}${truncation}\n`;
}

function isDebuggerAttached(wc: WebContents): boolean {
  return !wc.isDestroyed() && wc.debugger.isAttached();
}

async function stopInspecting(wc: WebContents, send: ElementPickSend): Promise<void> {
  if (!isDebuggerAttached(wc)) return;
  try {
    await send("Overlay.setInspectMode", { mode: "none", highlightConfig: HIGHLIGHT_CONFIG });
    await send("Overlay.disable");
  } catch (error) {
    // The page is gone, navigating, or its debugger session was recovered;
    // inspect mode does not outlive either. Keep the failure visible.
    console.warn("Browser element pick cleanup failed", error);
  }
}

/**
 * Resolve with the backend node the user clicked, or null when the pick ends
 * any other way: Escape, main-frame navigation, guest teardown, debugger
 * detach, Chromium cancelling inspect mode, or `signal` aborting.
 */
function waitForInspectedNode(
  wc: WebContents,
  signal: AbortSignal,
  send: ElementPickSend,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (backendNodeId: number | null, error?: unknown) => {
      if (settled) return;
      settled = true;
      wc.debugger.removeListener("message", onMessage);
      wc.debugger.removeListener("detach", onEnd);
      wc.removeListener("did-start-navigation", onNavigation);
      wc.removeListener("before-input-event", onInput);
      wc.removeListener("destroyed", onEnd);
      signal.removeEventListener("abort", onEnd);
      void stopInspecting(wc, send).then(() => {
        if (error) reject(error);
        else resolve(backendNodeId);
      });
    };
    const onEnd = () => finish(null);
    const onMessage = (_event: unknown, method: string, params: unknown) => {
      if (method === "Overlay.inspectModeCanceled") { finish(null); return; }
      if (method !== "Overlay.inspectNodeRequested") return;
      const id = Number((params as { backendNodeId?: unknown } | null)?.backendNodeId);
      if (Number.isInteger(id) && id > 0) finish(id);
    };
    const onNavigation = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame && !isInPlace) finish(null);
    };
    const onInput = (event: { preventDefault(): void }, input: { type: string; key: string }) => {
      if (input.type !== "keyDown" || input.key !== "Escape") return;
      event.preventDefault();
      finish(null);
    };
    wc.debugger.on("message", onMessage);
    wc.debugger.on("detach", onEnd);
    wc.on("did-start-navigation", onNavigation);
    wc.on("before-input-event", onInput);
    wc.once("destroyed", onEnd);
    signal.addEventListener("abort", onEnd, { once: true });
    if (signal.aborted) { finish(null); return; }
    send("Overlay.enable")
      .then(() => send("Overlay.setInspectMode", { mode: "searchForNode", highlightConfig: HIGHLIGHT_CONFIG }))
      .catch((error: unknown) => finish(null, error));
  });
}

async function accessibilityOf(
  backendNodeId: number,
  send: ElementPickSend,
): Promise<{ role?: string; name?: string }> {
  try {
    const tree = await send("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: false }) as {
      nodes?: Array<{ ignored?: boolean; role?: { value?: unknown }; name?: { value?: unknown } }>;
    };
    const node = tree?.nodes?.find((candidate) => !candidate.ignored);
    return {
      ...(typeof node?.role?.value === "string" ? { role: node.role.value } : {}),
      ...(typeof node?.name?.value === "string" ? { name: node.name.value } : {}),
    };
  } catch (error) {
    // Role and name are optional context; the markup alone is still useful.
    console.warn("Browser element pick accessibility lookup failed", error);
    return {};
  }
}

async function serializeNode(backendNodeId: number, send: ElementPickSend): Promise<unknown> {
  const resolved = await send("DOM.resolveNode", { backendNodeId, objectGroup: PICK_OBJECT_GROUP }) as {
    object?: { objectId?: unknown };
  };
  const objectId = resolved?.object?.objectId;
  if (typeof objectId !== "string") {
    throw errorWithCode("The selected element is no longer in the page.", "UNAVAILABLE");
  }
  try {
    const result = await send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: SERIALIZE_PICKED_ELEMENT,
      returnByValue: true,
      silent: true,
    }) as { result?: { value?: unknown }; exceptionDetails?: unknown };
    if (result?.exceptionDetails) {
      throw errorWithCode("The selected element could not be read.", "UNAVAILABLE");
    }
    return result?.result?.value;
  } finally {
    await send("Runtime.releaseObjectGroup", { objectGroup: PICK_OBJECT_GROUP }).catch((error: unknown) => {
      console.warn("Browser element pick release failed", error);
    });
  }
}

/**
 * Let the user choose one element in `wc` and return it serialized. The
 * caller owns the debugger session (`send` must already target an attached
 * session) and cancels through `signal`.
 */
export async function pickElement(
  wc: WebContents,
  signal: AbortSignal,
  send: ElementPickSend,
): Promise<ElementPickResult> {
  const backendNodeId = await waitForInspectedNode(wc, signal, send);
  if (backendNodeId === null || signal.aborted || wc.isDestroyed()) return CANCELLED;
  const page = { url: wc.getURL(), title: wc.getTitle() };
  const ax = await accessibilityOf(backendNodeId, send);
  if (signal.aborted) return CANCELLED;
  const raw = await serializeNode(backendNodeId, send);
  if (signal.aborted) return CANCELLED;
  const element = toPickedElement(raw, page, ax);
  if (!element) throw errorWithCode("The selected element could not be read.", "UNAVAILABLE");
  return { status: "picked", element };
}
