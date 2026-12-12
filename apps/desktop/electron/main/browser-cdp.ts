import type { WebContents } from "electron";
/** Chrome DevTools Protocol revision attached to the work-panel guest. */
export const BROWSER_CDP_PROTOCOL = "1.3";

/**
 * Deny-by-default CDP methods the public `pi.browser.cdp` API may send.
 * Cookie, storage, target, and network-interception methods stay off this list.
 */
export const BROWSER_CDP_ALLOWLIST = new Set([
  "Page.enable",
  "Page.reload",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.bringToFront",
  "DOM.enable",
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.getBoxModel",
  "DOM.describeNode",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.getOuterHTML",
  "DOM.getAttributes",
  "Runtime.enable",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.getProperties",
  "Runtime.awaitPromise",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "Console.enable",
]);

const MAX_EVALUATE_CHARS = 64 * 1024;
const MAX_CONSOLE_MESSAGES = 100;
const SCREENSHOT_MAX_WIDTH = 1280;
const SCREENSHOT_MAX_HEIGHT = 2048;

/** Largest scale (at most 1) that keeps a CSS-pixel area inside the screenshot limits once rendered at `ratio`. */
function screenshotScale(width: number, height: number, ratio: number): number {
  if (!(width > 0) || !(height > 0)) return 1;
  return Math.min(1, SCREENSHOT_MAX_WIDTH / (width * ratio), SCREENSHOT_MAX_HEIGHT / (height * ratio));
}

export type BrowserConsoleMessage = {
  type: string;
  text: string;
  timestamp: number;
};

export type AxNode = {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
  childIds?: string[];
};

export type SnapshotResult = {
  tree: string;
  url: string;
  title: string;
};

export function isAllowedCdpMethod(method: string): boolean {
  return BROWSER_CDP_ALLOWLIST.has(method.trim());
}

/** The in-flight domain setup of one attachment, shared by every caller on it. */
type Setup = { id: number; done: Promise<void> };

/**
 * Thrown to the callers of a setup that `detach` retired: the attachment they
 * waited for is gone, so they must not use the one that replaced it.
 */
function attachmentReplaced(): Error {
  return new Error("browser guest attachment was replaced");
}

/**
 * Flatten an accessibility tree into indented text with stable `eN` uids.
 * Ignored nodes are skipped; uids map to backend DOM node ids for click/fill.
 */
export function flattenAxTree(nodes: AxNode[]): {
  tree: string;
  uids: Map<string, number>;
} {
  const byId = new Map<string, AxNode>();
  for (const node of nodes) {
    if (typeof node.nodeId === "string") byId.set(node.nodeId, node);
  }
  const childIds = new Set<string>();
  for (const node of nodes) {
    for (const id of node.childIds ?? []) childIds.add(id);
  }
  const roots = nodes.filter(
    (node) => typeof node.nodeId === "string" && !childIds.has(node.nodeId),
  );
  const uids = new Map<string, number>();
  const lines: string[] = [];
  let next = 1;

  const walk = (node: AxNode, depth: number) => {
    if (!node.ignored) {
      const role = node.role?.value?.trim() || "Generic";
      const name = node.name?.value?.trim() ?? "";
      const uid = `e${next}`;
      next += 1;
      if (typeof node.backendDOMNodeId === "number") {
        uids.set(uid, node.backendDOMNodeId);
      }
      const label = name ? `${role} ${JSON.stringify(name)}` : role;
      lines.push(`${"  ".repeat(depth)}- ${uid} ${label}`);
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) walk(child, node.ignored ? depth : depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  return { tree: lines.join("\n") || "(empty)", uids };
}

function consoleText(args: unknown): string {
  if (!Array.isArray(args)) return String(args ?? "");
  return args
    .map((arg) => {
      if (!arg || typeof arg !== "object") return String(arg);
      const record = arg as { value?: unknown; description?: string; type?: string };
      if (typeof record.value === "string") return record.value;
      if (record.value !== undefined) return String(record.value);
      if (typeof record.description === "string") return record.description;
      return record.type ?? "";
    })
    .filter(Boolean)
    .join(" ");
}

/**
 * CDP session bound to one guest WebContents. Re-attaches when the view is
 * recreated. Snapshot uids are valid only until the next snapshot.
 */
export class BrowserCdp {
  private attachedId: number | null = null;
  private setup: Setup | null = null;
  private nextSetupId = 1;
  private uids = new Map<string, number>();
  private messages: BrowserConsoleMessage[] = [];
  private onDebuggerMessage?: (
    event: unknown,
    method: string,
    params: unknown,
  ) => void;

  isAttached(wc: WebContents): boolean {
    return this.attachedId === wc.id && !wc.isDestroyed() && wc.debugger.isAttached();
  }

  /**
   * Attach and enable the domain set, once per attachment. Callers that arrive
   * while the enable commands are pending wait on the same setup, so none of
   * them uses the attachment before it is ready. A rejected command tears the
   * attachment down and the next call attaches again; `detach` retires a
   * pending setup, which then sends nothing further and rejects its callers.
   */
  async attach(wc: WebContents): Promise<void> {
    if (wc.isDestroyed()) {
      throw new Error("browser guest is not available");
    }
    const joined = this.isAttached(wc) ? this.setup : undefined;
    if (joined) {
      await this.settle(joined, () => this.setup === joined);
      return;
    }
    this.detach();
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach(BROWSER_CDP_PROTOCOL);
    }
    this.attachedId = wc.id;
    this.onDebuggerMessage = (_event, method, params) => {
      if (method !== "Runtime.consoleAPICalled" && method !== "Console.messageAdded") {
        return;
      }
      const record = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
      const type =
        typeof record.type === "string"
          ? record.type
          : typeof (record.message as { level?: string } | undefined)?.level === "string"
            ? (record.message as { level: string }).level
            : "log";
      const text =
        method === "Console.messageAdded"
          ? String((record.message as { text?: string } | undefined)?.text ?? "")
          : consoleText(record.args);
      this.messages.push({ type, text, timestamp: Date.now() });
      if (this.messages.length > MAX_CONSOLE_MESSAGES) this.messages.shift();
    };
    wc.debugger.on("message", this.onDebuggerMessage);
    const setup = this.startSetup(wc);
    await this.settle(setup, () => this.setup === setup);
  }

  private startSetup(wc: WebContents): Setup {
    const id = this.nextSetupId++;
    const current = () => this.setup?.id === id;
    const done = this.enableDomains(wc, current);
    const setup = { id, done };
    this.setup = setup;
    done.catch(() => {
      // A retired setup has no attachment left to tear down.
      if (current()) this.detach(wc);
    });
    return setup;
  }

  private async enableDomains(wc: WebContents, current: () => boolean): Promise<void> {
    // Runtime.enable stays off: it makes the page observable (console
    // arguments gain inspector previews, so a large console.table becomes
    // measurably slower) and anti-debugging pages close their own tab in
    // response. Runtime.evaluate/callFunctionOn work without it, and
    // Console.enable delivers the console, including messages logged before
    // this attach.
    await this.ownedCommand(wc, current, "Console.enable");
    await this.ownedCommand(wc, current, "Page.enable");
    await this.ownedCommand(wc, current, "DOM.enable");
    await this.ownedCommand(wc, current, "Accessibility.enable");
    // Chromium ignores input on detached guests unless it emulates focus.
    // This does not focus or attach a native window, so background tools can
    // interact with their own page without disturbing the visible session.
    await this.ownedCommand(wc, current, "Emulation.setFocusEmulationEnabled", { enabled: true });
  }

  /**
   * Wait for a setup, and reject if the attachment it belongs to was retired
   * meanwhile, so no caller resumes onto an attachment it does not own.
   */
  private async settle(setup: Setup, owns: () => boolean): Promise<void> {
    await setup.done;
    if (!owns()) throw attachmentReplaced();
  }

  /**
   * One enable command of a setup. If `detach` retired the setup while the
   * command was in flight, the setup stops here and rejects: it sends nothing
   * further on the attachment that replaced it.
   */
  private async ownedCommand(
    wc: WebContents,
    current: () => boolean,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    await wc.debugger.sendCommand(method, params);
    if (!current()) throw attachmentReplaced();
  }

  detach(wc?: WebContents): void {
    const target = wc && !wc.isDestroyed() ? wc : null;
    if (target?.debugger.isAttached()) {
      if (this.onDebuggerMessage) {
        target.debugger.off("message", this.onDebuggerMessage);
      }
      try {
        target.debugger.detach();
      } catch {
        // Already detached.
      }
    }
    this.onDebuggerMessage = undefined;
    this.attachedId = null;
    this.setup = null;
    this.uids.clear();
  }

  async send(wc: WebContents, method: string, params?: unknown): Promise<unknown> {
    if (!isAllowedCdpMethod(method)) {
      throw Object.assign(new Error(`CDP method not allowed: ${method}`), {
        code: "PERMISSION_DENIED",
      });
    }
    await this.attach(wc);
    return wc.debugger.sendCommand(
      method,
      (params && typeof params === "object" ? params : {}) as Record<string, unknown>,
    );
  }

  async snapshot(wc: WebContents): Promise<SnapshotResult> {
    await this.attach(wc);
    const raw = (await wc.debugger.sendCommand("Accessibility.getFullAXTree")) as {
      nodes?: AxNode[];
    };
    const flattened = flattenAxTree(Array.isArray(raw?.nodes) ? raw.nodes : []);
    this.uids = flattened.uids;
    return {
      tree: flattened.tree,
      url: wc.getURL(),
      title: wc.getTitle(),
    };
  }

  async screenshot(
    wc: WebContents,
    input: { fullPage?: boolean } = {},
  ): Promise<{ mimeType: string; data: string }> {
    await this.attach(wc);
    const metrics = (await wc.debugger.sendCommand("Page.getLayoutMetrics")) as {
      contentSize?: { width?: number; height?: number };
      cssContentSize?: { width?: number; height?: number };
      cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
    };
    // A viewport capture uses Chromium's visible viewport directly. Supplying
    // a CSS clip here is unsafe: page zoom changes the clip coordinate space.
    const ratio = await this.devicePixelRatio(wc);
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (input.fullPage) {
      const size = metrics.cssContentSize ?? metrics.contentSize ?? { width: 0, height: 0 };
      const width = Math.max(1, Number(size.width) || 1);
      const height = Math.max(1, Number(size.height) || 1);
      clip = { x: 0, y: 0, width, height, scale: screenshotScale(width, height, ratio) };
    }
    const result = (await wc.debugger.sendCommand("Page.captureScreenshot", {
      format: "jpeg",
      quality: 70,
      ...(clip ? { clip, captureBeyondViewport: true } : {}),
    })) as { data?: string };
    if (typeof result?.data !== "string" || !result.data) {
      throw new Error("screenshot produced no data");
    }
    const { nativeImage } = await import("electron");
    if (!nativeImage) {
      if (process.versions.electron) {
        throw new Error("screenshot image normalization is unavailable in Electron");
      }
      return { mimeType: "image/jpeg", data: result.data };
    }
    const image = nativeImage.createFromBuffer(Buffer.from(result.data, "base64"));
    const size = image.getSize();
    if (size.width < 1 || size.height < 1) {
      throw new Error("screenshot produced an invalid image");
    }
    if (size.width <= SCREENSHOT_MAX_WIDTH && size.height <= SCREENSHOT_MAX_HEIGHT) {
      return { mimeType: "image/jpeg", data: result.data };
    }
    const scale = Math.min(
      SCREENSHOT_MAX_WIDTH / size.width,
      SCREENSHOT_MAX_HEIGHT / size.height,
    );
    const resized = image.resize({
      width: Math.max(1, Math.floor(size.width * scale)),
      height: Math.max(1, Math.floor(size.height * scale)),
    });
    const resizedSize = resized.getSize();
    if (resizedSize.width > SCREENSHOT_MAX_WIDTH || resizedSize.height > SCREENSHOT_MAX_HEIGHT) {
      throw new Error("screenshot could not be resized to provider-safe dimensions");
    }
    return { mimeType: "image/jpeg", data: resized.toJPEG(70).toString("base64") };
  }

  private async devicePixelRatio(wc: WebContents): Promise<number> {
    try {
      const evaluated = (await wc.debugger.sendCommand("Runtime.evaluate", {
        expression: "window.devicePixelRatio",
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      const value = Number(evaluated?.result?.value);
      return Number.isFinite(value) && value > 0 ? value : 1;
    } catch {
      return 1;
    }
  }

  async click(wc: WebContents, uid: string): Promise<void> {
    const backendNodeId = this.requireUid(uid);
    await this.attach(wc);
    await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false });
    await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    const resolved = (await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId })) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) throw Object.assign(new Error(`could not resolve ${uid}`), { code: "NOT_FOUND" });
    // CDP box quads can include the detached native view's offscreen offset.
    // Resolve the actual element in its page viewport, then use trusted input.
    const evaluated = (await wc.debugger.sendCommand("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function () {
        const view = this.ownerDocument.defaultView;
        let rect = this.getBoundingClientRect();
        if (rect.left < 0 || rect.top < 0 || rect.right > view.innerWidth || rect.bottom > view.innerHeight) {
          this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        }
        return new Promise(resolve => view.requestAnimationFrame(() => view.requestAnimationFrame(() => {
          rect = this.getBoundingClientRect();
          const left = Math.max(0, rect.left), right = Math.min(view.innerWidth, rect.right);
          const top = Math.max(0, rect.top), bottom = Math.min(view.innerHeight, rect.bottom);
          resolve(right > left && bottom > top ? { x: (left + right) / 2, y: (top + bottom) / 2 } : null);
        })));
      }`,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: { x?: number; y?: number } | null } };
    const point = evaluated.result?.value;
    if (typeof point?.x !== "number" || typeof point.y !== "number" || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      throw Object.assign(new Error(`no visible box for ${uid}`), { code: "NOT_FOUND" });
    }
    const { x, y } = point;
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseMoved", x, y, button: "none", buttons: 0,
    });
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
      buttons: 0,
    });
  }

  async fill(wc: WebContents, uid: string, text: string): Promise<void> {
    const backendNodeId = this.requireUid(uid);
    await this.attach(wc);
    const resolved = (await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId })) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) {
      throw Object.assign(new Error(`could not resolve ${uid}`), { code: "NOT_FOUND" });
    }
    await wc.debugger.sendCommand("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function (value) {
        this.focus({ preventScroll: true });
        if ("value" in this) {
          this.value = value;
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return;
        }
        this.textContent = value;
        this.dispatchEvent(new Event("input", { bubbles: true }));
      }`,
      arguments: [{ value: text }],
    });
  }

  async evaluate(wc: WebContents, expression: string): Promise<unknown> {
    await this.attach(wc);
    const result = (await wc.debugger.sendCommand("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { value?: unknown; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (result.exceptionDetails) {
      const message =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        "evaluation failed";
      throw Object.assign(new Error(message), { code: "TOOL_FAILED" });
    }
    const value = result.result?.value ?? result.result?.description ?? null;
    const serialized = JSON.stringify(value);
    if (serialized && serialized.length > MAX_EVALUATE_CHARS) {
      return {
        truncated: true,
        value: serialized.slice(0, MAX_EVALUATE_CHARS),
      };
    }
    return value;
  }

  console(limit = 50): BrowserConsoleMessage[] {
    const cap = Math.min(MAX_CONSOLE_MESSAGES, Math.max(1, Math.floor(limit) || 50));
    return this.messages.slice(-cap);
  }

  private requireUid(uid: string): number {
    const id = this.uids.get(uid.trim());
    if (typeof id !== "number") {
      throw Object.assign(
        new Error(`unknown or stale uid "${uid}"; call snapshot first`),
        { code: "INVALID_ARGUMENT" },
      );
    }
    return id;
  }
}
