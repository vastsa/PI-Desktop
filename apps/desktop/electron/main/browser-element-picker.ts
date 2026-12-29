import type { WebContents } from "electron";
import { MAX_PICKED_HTML_CHARS, SERIALIZE_PICKED_ELEMENT, serializeAtPoint } from "./browser-element-markup";
export { MAX_PICKED_HTML_CHARS } from "./browser-element-markup";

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


function errorWithCode(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function boundedUrl(value: string): string {
  const url = URL.parse(value);
  if (!url || !["https:", "http:", "file:"].includes(url.protocol)) return "[redacted]";
  url.username = url.password = url.search = url.hash = "";
  return url.href.length > MAX_URL_CHARS ? `${url.href.slice(0, MAX_URL_CHARS - 1)}…` : url.href;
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
): PickedElement | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const { tagName, selector, html, length, frameUrl } = record;
  if (typeof tagName !== "string" || !/^[a-z][a-z0-9-]{0,63}$/i.test(tagName)) return null;
  if (typeof selector !== "string" || typeof html !== "string" || !html) return null;
  const kept = html.slice(0, MAX_PICKED_HTML_CHARS);
  const total = typeof length === "number" && Number.isFinite(length) ? length : html.length;
  const role = boundedLabel(record.role);
  const name = boundedLabel(record.name);
  return {
    url: boundedUrl(page.url),
    title: page.title === page.url || /^(https?:|file:|data:|blob:)/i.test(page.title.trimStart()) ? "" : boundedLabel(page.title) ?? "",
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
  return value.replace(/[\r\n]+/g, " ").replace(/--(?=!?>)/g, "- -");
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
    ? "\n<!-- Markup truncated at the capture limit. -->"
    : "";
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">`;
  return `<!-- ${header.join("\n")} -->\n${policy}\n${element.html}${truncation}\n`;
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
  private readonly starting = new Set<Promise<void>>();
  private report?: (ready: boolean) => void;
  private fail?: (error: unknown) => void;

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

  async start(fail: (error: unknown) => void, report?: (ready: boolean) => void): Promise<void> {
    this.fail = fail;
    this.report = report;
    this.inspecting = true;
    await this.begin(undefined);
  }

  /** Leave inspect mode everywhere; the frames stay attached for reading. */
  async stop(): Promise<void> {
    this.inspecting = false;
    await Promise.allSettled(this.starting);
    if (!isDebuggerAttached(this.wc)) return;
    await Promise.all([undefined, ...this.frames.keys()].map(async sessionId => {
      try {
        await this.send("Overlay.setInspectMode", { mode: "none", highlightConfig: HIGHLIGHT_CONFIG }, sessionId);
        await this.send("Overlay.disable", undefined, sessionId);
      } catch (error) {
        // A frame session only refuses once its frame is gone (a navigation
        // tears cross-origin frames down before their detach event arrives),
        // and its inspect mode went with it.
        if (sessionId) return;
        // The page is gone, navigating, or its debugger session was
        // recovered; inspect mode does not outlive either. Keep it visible.
        console.warn("Browser element pick cleanup failed", error);
      }
    }));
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
    await Promise.all(frames.map(async ([sessionId, parent]) => {
      if (!isDebuggerAttached(this.wc)) return;
      await this.send("Target.detachFromTarget", { sessionId }, parent).catch(() => undefined);
    }));
  }

  private async begin(sessionId: string | undefined): Promise<void> {
    if (this.starting.size === 0) this.report?.(false);
    const pending = this.inspect(sessionId);
    this.starting.add(pending);
    try {
      await pending;
    } finally {
      this.starting.delete(pending);
    }
    if (this.inspecting && !this.starting.size) this.report?.(true);
  }

  private async inspect(sessionId: string | undefined): Promise<void> {
    // A frame session starts with its DOM agent off, and Overlay needs it.
    if (sessionId) await this.send("DOM.enable", undefined, sessionId);
    if (!this.inspecting || !this.owns(sessionId)) return;
    await this.send("Overlay.enable", undefined, sessionId);
    if (!this.inspecting || !this.owns(sessionId)) return;
    await this.send("Overlay.setInspectMode", { mode: "searchForNode", highlightConfig: HIGHLIGHT_CONFIG }, sessionId);
    if (!this.inspecting || !this.owns(sessionId)) return;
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
    this.begin(sessionId).catch((error: unknown) => {
      if (this.inspecting && this.owns(sessionId)) this.fail?.(error);
      else if (this.inspecting && !this.starting.size) this.report?.(true);
    });
  };
}

type Point = { x: number; y: number };
type InspectedNode = { backendNodeId: number; sessionId?: string; point?: Point };

/**
 * Resolve with the backend node the user clicked, or null when the pick ends
 * any other way: Escape, main-frame navigation, guest teardown, debugger
 * detach, Chromium cancelling inspect mode, or `signal` aborting.
 */
function waitForInspectedNode(
  wc: WebContents,
  signal: AbortSignal,
  sessions: InspectSessions,
  report?: (ready: boolean) => void,
): Promise<InspectedNode | null> {
  return new Promise((resolve, reject) => {
    let point: Point | undefined;
    const onMouse = (_event: unknown, input: Electron.MouseInputEvent) => {
      if (input.type === "mouseDown") point = { x: input.x, y: input.y };
    };
    let settled = false;
    const finish = (node: InspectedNode | null, error?: unknown) => {
      if (settled) return;
      settled = true;
      if (node) report?.(false);
      wc.debugger.removeListener("message", onMessage);
      wc.debugger.removeListener("detach", onEnd);
      wc.removeListener("did-start-navigation", onNavigation);
      wc.removeListener("before-input-event", onInput);
      wc.removeListener("before-mouse-event", onMouse);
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
      if (Number.isInteger(id) && id > 0) finish({ backendNodeId: id, sessionId, point: sessionId ? undefined : point });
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
    wc.on("before-mouse-event", onMouse);
    wc.once("destroyed", onEnd);
    signal.addEventListener("abort", onEnd, { once: true });
    if (signal.aborted) { finish(null); return; }
    const fail = (error: unknown) => finish(null, error);
    sessions.start(fail, report).catch(fail);
  });
}


type CallResult = { result?: { value?: unknown }; exceptionDetails?: unknown };

/** Read the element the picked node stands for: its role and name, and its markup. */
async function readElement(
  { backendNodeId, point }: InspectedNode,
  send: ElementPickSend,
  signal: AbortSignal,
): Promise<unknown> {
  if (!point) {
    const box = await send("DOM.getBoxModel", { backendNodeId }) as { model?: { border?: number[] } };
    const quad = box.model?.border;
    if (!quad || quad.length !== 8) throw errorWithCode("The picked element has no box.", "UNAVAILABLE");
    point = { x: Math.floor((quad[0] + quad[4]) / 2), y: Math.floor((quad[1] + quad[5]) / 2) };
  }
  const hitTest = async () => await send("DOM.getNodeForLocation", point) as { frameId?: string; backendNodeId?: number };
  const { frameId, backendNodeId: hit } = await hitTest();
  if (!frameId) throw errorWithCode("The picked frame is unavailable.", "UNAVAILABLE");
  if (signal.aborted) return null;
  const world = await send("Page.createIsolatedWorld", { frameId, worldName: "pi-browser-element-pick" }) as { executionContextId?: number };
  if (!world.executionContextId) throw errorWithCode("No isolated context for the picked element.", "UNAVAILABLE");
  if (hit === backendNodeId) {
    const direct = await send("Runtime.evaluate", {
      contextId: world.executionContextId, expression: serializeAtPoint(point), returnByValue: true, silent: true,
    }) as CallResult;
    if (signal.aborted) return null;
    if (direct.result?.value && (await hitTest()).backendNodeId === backendNodeId) return direct.result.value;
  }
  const resolved = await send("DOM.resolveNode", { backendNodeId, executionContextId: world.executionContextId, objectGroup: PICK_OBJECT_GROUP }) as {
    object?: { objectId?: unknown };
  };
  const nodeId = resolved?.object?.objectId;
  if (typeof nodeId !== "string") {
    throw errorWithCode("The selected element is no longer in the page.", "UNAVAILABLE");
  }
  const unreadable = () => errorWithCode("The selected element could not be read.", "UNAVAILABLE");
  try {
    if (signal.aborted) return null;
    const result = await send("Runtime.callFunctionOn", {
      objectId: nodeId,
      functionDeclaration: SERIALIZE_PICKED_ELEMENT,
      returnByValue: true,
      silent: true,
    }) as CallResult;
    if (result?.exceptionDetails) throw unreadable();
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
  report?: (ready: boolean) => void,
): Promise<ElementPickResult> {
  const sessions = new InspectSessions(wc, send);
  let picked: PickedElement | null = null;
  try {
    const node = await waitForInspectedNode(wc, signal, sessions, report);
    if (node === null || signal.aborted || wc.isDestroyed()) return CANCELLED;
    // The node id is only meaningful in the session that reported it.
    const inNodeSession: ElementPickSend = (method, params) => send(method, params, node.sessionId);
    const page = { url: wc.getURL(), title: wc.getTitle() };
    const read = await readElement(node, inNodeSession, signal);
    if (signal.aborted) return CANCELLED;
    picked = toPickedElement(read, page);
    if (!picked) throw errorWithCode("The selected element could not be read.", "UNAVAILABLE");
  } finally {
    await sessions.release();
  }
  return signal.aborted || wc.isDestroyed() ? CANCELLED : { status: "picked", element: picked };
}
