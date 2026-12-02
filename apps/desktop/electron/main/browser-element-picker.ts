import type { WebContents } from "electron";

/**
 * User-driven element picking on a Browser guest page (#2393).
 *
 * The picker drives Chromium's own inspect mode over CDP (`Overlay`), so the
 * hover highlight is drawn by the browser and no script is injected into the
 * page while the user is choosing. Cross-origin iframes render in their own
 * process, out of reach of the page's inspect mode, so each one is attached
 * for the duration of the pick and inspected in its own session. Once the
 * user clicks, the chosen node is serialized once in its document and
 * validated here: page output is untrusted data and only bounded strings
 * leave this module.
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
  /** Document URL when the element is inside an iframe. */
  frameUrl?: string;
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

/** Send a CDP command to the page, or to an attached frame `sessionId`. */
export type ElementPickSend = (
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) => Promise<unknown>;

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
  const frameUrl = window !== window.top ? document.URL : undefined;
  return { tagName: element.localName, selector, html: html.slice(0, MAX_HTML), length: html.length, frameUrl };
}`;

/**
 * Inspect mode reports the node under the pointer, which can be a
 * pseudo-element (a `::before` overlay on a styled button, a `::marker`) or
 * a text node. Both stand for the element they belong to; no element's own
 * name starts with a colon.
 */
const OWNING_ELEMENT = `function () {
  let node = this;
  while (node && (node.nodeType !== 1 || node.localName.charAt(0) === ":")) node = node.parentElement;
  return node;
}`;

function errorWithCode(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function boundedUrl(value: string): string {
  return value.length > MAX_URL_CHARS ? `${value.slice(0, MAX_URL_CHARS - 1)}…` : value;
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
  const { tagName, selector, html, length, frameUrl } = record;
  if (typeof tagName !== "string" || !/^[a-z][a-z0-9-]{0,63}$/i.test(tagName)) return null;
  if (typeof selector !== "string" || typeof html !== "string" || !html) return null;
  const kept = html.slice(0, MAX_PICKED_HTML_CHARS);
  const total = typeof length === "number" && Number.isFinite(length) ? length : html.length;
  const role = boundedLabel(ax.role);
  const name = boundedLabel(ax.name);
  return {
    url: boundedUrl(page.url),
    title: boundedLabel(page.title) ?? "",
    ...(typeof frameUrl === "string" && frameUrl ? { frameUrl: boundedUrl(frameUrl) } : {}),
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

/** Text for a picked element: a context header, then its markup. */
export function formatPickedElement(element: PickedElement): string {
  const header = [
    "Picked element",
    `URL: ${commentSafe(element.url)}`,
    ...(element.title ? [`Title: ${commentSafe(element.title)}`] : []),
    ...(element.frameUrl ? [`Frame: ${commentSafe(element.frameUrl)}`] : []),
    `Selector: ${commentSafe(element.selector)}`,
    ...(element.role
      ? [`Accessibility: ${commentSafe(element.role)}${element.name ? ` "${commentSafe(element.name)}"` : ""}`]
      : []),
  ];
  const truncation = element.truncated
    ? `\n<!-- Markup truncated to the first ${MAX_PICKED_HTML_CHARS} characters. -->`
    : "";
  return `<!-- ${header.join("\n")} -->\n${element.html}${truncation}\n`;
}

function isDebuggerAttached(wc: WebContents): boolean {
  return !wc.isDestroyed() && wc.debugger.isAttached();
}

const AUTO_ATTACH = { waitForDebuggerOnStart: false, flatten: true };

/**
 * The page session plus every iframe session auto-attached during one pick.
 * Out-of-process iframes (and the iframes inside them) are attached as they
 * appear and inspected alongside the page; other targets such as workers are
 * let go at once. `release` hands every attached frame back.
 */
class InspectSessions {
  /** Attached iframe session → the session that attached it (undefined = page). */
  private readonly frames = new Map<string, string | undefined>();
  private inspecting = false;

  private readonly wc: WebContents;
  private readonly send: ElementPickSend;

  constructor(wc: WebContents, send: ElementPickSend) {
    this.wc = wc;
    this.send = send;
    wc.debugger.on("message", this.onMessage);
  }

  /** Whether `sessionId` (falsy = the page) belongs to this pick. */
  owns(sessionId: string | undefined): boolean {
    return !sessionId || this.frames.has(sessionId);
  }

  async start(): Promise<void> {
    this.inspecting = true;
    await this.inspect(undefined);
  }

  /** Leave inspect mode everywhere; the frames stay attached for reading. */
  async stop(): Promise<void> {
    this.inspecting = false;
    if (!isDebuggerAttached(this.wc)) return;
    for (const sessionId of [undefined, ...this.frames.keys()]) {
      try {
        await this.send("Overlay.setInspectMode", { mode: "none", highlightConfig: HIGHLIGHT_CONFIG }, sessionId);
        await this.send("Overlay.disable", undefined, sessionId);
      } catch (error) {
        // A frame session only refuses once its frame is gone (a navigation
        // tears cross-origin frames down before their detach event arrives),
        // and its inspect mode went with it.
        if (sessionId) continue;
        // The page is gone, navigating, or its debugger session was
        // recovered; inspect mode does not outlive either. Keep it visible.
        console.warn("Browser element pick cleanup failed", error);
      }
    }
  }

  async release(): Promise<void> {
    // Attach events sent before auto-attach is off arrive before its reply,
    // so every frame this pick attached is known once it returns.
    if (isDebuggerAttached(this.wc)) {
      await this.send("Target.setAutoAttach", { autoAttach: false, ...AUTO_ATTACH }).catch((error: unknown) => {
        console.warn("Browser element pick could not stop attaching frames", error);
      });
    }
    this.wc.debugger.removeListener("message", this.onMessage);
    const frames = [...this.frames].reverse();
    this.frames.clear();
    // Nested frames first, each through the session that attached it. A
    // refusal means the frame (or the frame holding it) is already gone,
    // which detached its session too.
    for (const [sessionId, parent] of frames) {
      if (!isDebuggerAttached(this.wc)) return;
      await this.send("Target.detachFromTarget", { sessionId }, parent).catch(() => undefined);
    }
  }

  private async inspect(sessionId: string | undefined): Promise<void> {
    // A frame session starts with its DOM agent off, and Overlay needs it.
    if (sessionId) await this.send("DOM.enable", undefined, sessionId);
    await this.send("Overlay.enable", undefined, sessionId);
    await this.send("Overlay.setInspectMode", { mode: "searchForNode", highlightConfig: HIGHLIGHT_CONFIG }, sessionId);
    await this.send("Target.setAutoAttach", { autoAttach: true, ...AUTO_ATTACH }, sessionId);
  }

  private readonly onMessage = (_event: unknown, method: string, params: unknown, eventSession?: string) => {
    const parent = eventSession || undefined;
    if (!this.owns(parent)) return;
    const record = (params ?? {}) as { sessionId?: unknown; targetInfo?: { type?: unknown } };
    const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
    if (!sessionId) return;
    if (method === "Target.detachedFromTarget") {
      this.frames.delete(sessionId);
      return;
    }
    if (method !== "Target.attachedToTarget") return;
    if (record.targetInfo?.type !== "iframe") {
      void this.send("Target.detachFromTarget", { sessionId }, parent).catch((error: unknown) => {
        console.warn("Browser element pick target detach failed", error);
      });
      return;
    }
    this.frames.set(sessionId, parent);
    if (!this.inspecting) return;
    this.inspect(sessionId).catch((error: unknown) => {
      // That frame stays unpickable (it may already be gone); the page and
      // other frames keep working.
      console.warn("Browser element pick could not inspect a frame", error);
    });
  };
}

type InspectedNode = { backendNodeId: number; sessionId?: string };

/**
 * Resolve with the backend node the user clicked, or null when the pick ends
 * any other way: Escape, main-frame navigation, guest teardown, debugger
 * detach, Chromium cancelling inspect mode, or `signal` aborting.
 */
function waitForInspectedNode(
  wc: WebContents,
  signal: AbortSignal,
  sessions: InspectSessions,
): Promise<InspectedNode | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (node: InspectedNode | null, error?: unknown) => {
      if (settled) return;
      settled = true;
      wc.debugger.removeListener("message", onMessage);
      wc.debugger.removeListener("detach", onEnd);
      wc.removeListener("did-start-navigation", onNavigation);
      wc.removeListener("before-input-event", onInput);
      wc.removeListener("destroyed", onEnd);
      signal.removeEventListener("abort", onEnd);
      void sessions.stop().then(() => {
        if (error) reject(error);
        else resolve(node);
      });
    };
    const onEnd = () => finish(null);
    const onMessage = (_event: unknown, method: string, params: unknown, eventSession?: string) => {
      const sessionId = eventSession || undefined;
      if (!sessions.owns(sessionId)) return;
      if (method === "Overlay.inspectModeCanceled") { finish(null); return; }
      if (method !== "Overlay.inspectNodeRequested") return;
      const id = Number((params as { backendNodeId?: unknown } | null)?.backendNodeId);
      if (Number.isInteger(id) && id > 0) finish({ backendNodeId: id, ...(sessionId ? { sessionId } : {}) });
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
    sessions.start().catch((error: unknown) => finish(null, error));
  });
}

async function accessibilityOf(
  objectId: string,
  send: ElementPickSend,
): Promise<{ role?: string; name?: string }> {
  try {
    const tree = await send("Accessibility.getPartialAXTree", { objectId, fetchRelatives: false }) as {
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

type CallResult = { result?: { value?: unknown; objectId?: unknown }; exceptionDetails?: unknown };

/** Read the element the picked node stands for: its role and name, and its markup. */
async function readElement(
  backendNodeId: number,
  send: ElementPickSend,
  signal: AbortSignal,
): Promise<{ raw: unknown; ax: { role?: string; name?: string } } | null> {
  const resolved = await send("DOM.resolveNode", { backendNodeId, objectGroup: PICK_OBJECT_GROUP }) as {
    object?: { objectId?: unknown };
  };
  const nodeId = resolved?.object?.objectId;
  if (typeof nodeId !== "string") {
    throw errorWithCode("The selected element is no longer in the page.", "UNAVAILABLE");
  }
  const unreadable = () => errorWithCode("The selected element could not be read.", "UNAVAILABLE");
  try {
    // The owner joins the node's object group, so one release frees both.
    const owner = await send("Runtime.callFunctionOn", {
      objectId: nodeId,
      functionDeclaration: OWNING_ELEMENT,
      silent: true,
    }) as CallResult;
    const objectId = owner?.result?.objectId;
    if (owner?.exceptionDetails || typeof objectId !== "string") throw unreadable();
    const ax = await accessibilityOf(objectId, send);
    if (signal.aborted) return null;
    const result = await send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: SERIALIZE_PICKED_ELEMENT,
      returnByValue: true,
      silent: true,
    }) as CallResult;
    if (result?.exceptionDetails) throw unreadable();
    return { raw: result?.result?.value, ax };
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
  const sessions = new InspectSessions(wc, send);
  try {
    const node = await waitForInspectedNode(wc, signal, sessions);
    if (node === null || signal.aborted || wc.isDestroyed()) return CANCELLED;
    // The node id is only meaningful in the session that reported it.
    const inNodeSession: ElementPickSend = (method, params) => send(method, params, node.sessionId);
    const page = { url: wc.getURL(), title: wc.getTitle() };
    const read = await readElement(node.backendNodeId, inNodeSession, signal);
    if (read === null || signal.aborted) return CANCELLED;
    const element = toPickedElement(read.raw, page, read.ax);
    if (!element) throw errorWithCode("The selected element could not be read.", "UNAVAILABLE");
    return { status: "picked", element };
  } finally {
    await sessions.release();
  }
}
