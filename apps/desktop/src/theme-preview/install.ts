import { sanitizeThemeCss } from "@pi-desktop/plugin-sdk";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { catalog, resolveComponent, resolveScene, scenes, type Request, type Scene } from "./catalog";
import { bounds, enableSimulation, identify, inspect, target } from "./dom";

declare global {
  interface Window {
    themePreview?: { request(input: Request): Promise<unknown> };
  }
}

const version = 1;
const size = (value: number | undefined, fallback: number) =>
  value && Number.isFinite(value) && value > 0 ? Math.min(8192, Math.ceil(value)) : fallback;

export function installPreview(container: HTMLElement) {
  // Some shared component dependencies read preferences at module evaluation.
  // Never let those reads reach persisted state, even in a reused partition.
  for (const key of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(window, key, { value: {
      length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {}, clear() {},
    } });
  }
  const policy = document.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = "img-src 'self' data: plugin-asset:; font-src 'self' data: plugin-asset:; media-src 'none'; object-src 'none'; base-uri 'none'";
  document.head.append(policy);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  // Native input must not reach application commands, clipboard or navigation.
  let toggling = false;
  for (const name of ["click", "auxclick", "dblclick", "contextmenu", "keydown", "keyup", "paste", "copy", "cut", "beforeinput", "submit", "drop", "pointerdown", "mousedown"]) {
    window.addEventListener(name, (event) => {
      if (toggling && name === "click") return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, { capture: true, signal });
  }
  const root = createRoot(container);
  const theme = new CSSStyleSheet();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, theme];
  let scene: Scene = "chat";
  let states: string[] = [];
  let generation = 0;
  let width = innerWidth;
  let height = innerHeight;
  const ready = import("./Scenes").then((module) => {
    if (!signal.aborted) for (const sheet of document.styleSheets) enableSimulation(sheet);
    return module;
  });

  async function run(input: Request) {
    if (signal.aborted) throw new Error("Preview closed");
    const { action, component, x, y } = input;
    if (action === "components") return { version, scenes, components: catalog };
    if (action === "inspect" || action === "hitTest") {
      const node = target(action === "inspect" ? component : undefined, x, y);
      if (!node) return { version, component: null, bounds: null };
      return action === "inspect" ? { version, ...inspect(node, theme) } :
        { version, id: node.dataset.themeComponent, component: resolveComponent(node.dataset.themeComponent), bounds: bounds(node) };
    }
    if (action !== "render" && action !== "interact") throw new TypeError("Unknown preview action");
    const { Scenes } = await ready;
    if (signal.aborted) throw new Error("Preview closed");
    const id = component ?? (action === "interact" ? target(undefined, x, y)?.dataset.themeComponent : undefined);
    const item = resolveComponent(id);
    if (id !== undefined && !item) return { version, component: null, bounds: [] };
    const initial = action === "render";
    if (input.css !== undefined || initial) {
      const urls = new Set(input.approvedAssets);
      const css = input.css || ":root{}";
      const checked = sanitizeThemeCss(css, 524288, url =>
        url.startsWith("plugin-asset://") && urls.has(url) ? url : null);
      if (!checked.ok) throw new TypeError(checked.error);
      theme.replaceSync(checked.css);
      enableSimulation(theme);
    }
    // A rejected stylesheet must leave the previous interaction frame intact.
    scene = resolveScene(input.scene, initial ? item?.scene ?? "chat" : scene);
    width = size(input.width, initial ? innerWidth : width);
    height = size(input.height, initial ? innerHeight : height);
    states = input.states?.length || initial ? input.states ?? [] : states;
    if (!initial && !input.states?.length && id?.startsWith("chat.tool")) {
      const open = !!document.querySelector(".tool-row.open");
      states = [...states.filter((s) => s !== "expanded" && s !== "collapsed"), open ? "collapsed" : "expanded"];
    }
    if (initial || input.base) document.documentElement.dataset.theme = input.base === "light" ? "light" : "dark";
    Object.assign(container.style, { width: `${width}px`, height: `${height}px`, overflow: "auto",
      padding: scene === "sidebar" || scene === "workspace" ? "0" : "24px", boxSizing: "border-box" });
    flushSync(() => root.render(createElement(Scenes, { scene, states, key: ++generation })));
    if (!states.includes("collapsed") && (scene === "tools" || states.includes("expanded") || id === "chat.tool.content")) {
      toggling = true;
      try { flushSync(() => container.querySelector<HTMLButtonElement>(".tool-row-header")?.click()); }
      finally { toggling = false; }
    }
    const nodes = identify();
    const selected = id ? target(id) : nodes.find((node) => resolveComponent(node.dataset.themeComponent)?.scene === scene);
    if (selected) {
      if (states.includes("focus")) {
        const focus = selected.matches("button, [contenteditable]") ? selected : selected.querySelector<HTMLElement>("[contenteditable], button, input");
        focus?.focus({ preventScroll: true });
      }
      for (const state of ["hover", "active"]) {
        if (!states.includes(state)) continue;
        for (let node: HTMLElement | null = selected; node && node !== document.body && node !== container; node = node.parentElement) {
          node.setAttribute(`data-preview-${state}`, "");
        }
      }
    }
    await document.fonts.ready;
    for (const animation of document.getAnimations()) {
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
    }
    return { version, scene, states, width, height, components: catalog, bounds: identify().map(bounds) };
  }

  let queue = Promise.resolve();
  window.themePreview = { request(input) {
    const result = queue.then(() => run(input));
    queue = result.then(() => undefined, () => undefined);
    return result;
  } };
  window.addEventListener("pagehide", () => {
    lifetime.abort();
    root.unmount();
    policy.remove();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== theme);
    delete window.themePreview;
  }, { once: true });
  return ready.then(() => undefined);
}
