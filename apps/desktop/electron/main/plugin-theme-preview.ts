import { enableThemeCanvas } from "./theme-canvas-protocol";
import { BrowserWindow } from "electron";
import { join } from "node:path";
import { getModuleDirectory } from "./module-path";
import { THEME_CSS_MAX_BYTES, THEME_ASSET_MAX_BYTES, type PluginThemePreviewInput } from "@pi-desktop/plugin-sdk";

const surfaces = new Map<string, Surface>();
interface Surface {
  win: BrowserWindow;
  tail: Promise<unknown>;
  pending: number;
  timer?: ReturnType<typeof setTimeout>;
}

export function releaseThemePreview(owner: string) {
  const surface = surfaces.get(owner);
  if (!surface) return;
  surfaces.delete(owner);
  clearTimeout(surface.timer);
  if (!surface.win.isDestroyed()) surface.win.destroy();
}

function open(owner: string): Surface {
  if (surfaces.size >= 4) throw new Error("Too many theme previews");
  const win = new BrowserWindow({
    show: false, frame: false, useContentSize: true, skipTaskbar: true, focusable: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  const dev = process.env.ELECTRON_RENDERER_URL;
  const load = dev ? win.loadURL(new URL("?themePreview=1", dev).href)
    : win.loadFile(join(getModuleDirectory(import.meta.url), "../renderer/index.html"), { query: { themePreview: "1" } });
  const surface: Surface = { win, pending: 0, tail: load };
  surfaces.set(owner, surface);
  win.once("closed", () => {
    clearTimeout(surface.timer);
    if (surfaces.get(owner) === surface) surfaces.delete(owner);
  });
  return surface;
}

function size(value: unknown, fallback: number, max: number) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(240, Math.min(max, Math.round(value))) : fallback;
}

/** Accept only data; the renderer has neither preload nor the main window's IPC bridge. */
export async function previewTheme(owner: string, input: PluginThemePreviewInput, approvedAssets: string[]): Promise<Record<string, unknown>> {
  if (input.action === "dispose") { releaseThemePreview(owner); return { ok: true }; }
  if (input.action === "validate") return { ok: true, css: input.css, assets: approvedAssets };
  if (input.action === "capabilities") return {
    version: 1, liveCanvas: enableThemeCanvas(owner), maxCssBytes: THEME_CSS_MAX_BYTES, maxAssetBytes: THEME_ASSET_MAX_BYTES,
    scenes: ["chat", "tools", "sidebar", "markdown", "code", "home", "settings", "composer", "workspace", "dialog", "menu"],
  };
  if (!["render", "components", "inspect", "interact", "hitTest"].includes(input.action)) throw new Error("Unknown preview action");
  const text = (value: unknown) => typeof value === "string" ? value.slice(0, 128) : undefined;
  const request = {
    approvedAssets,
    action: input.action, css: input.css, base: input.base === "light" ? "light" : "dark",
    width: size(input.width, 1280, 2560), height: size(input.height, 800, 1600),
    component: text(input.component), scene: text(input.scene),
    states: Array.isArray(input.states) ? input.states.slice(0, 12).map(text).filter(Boolean) : [],
    x: Number(input.x) || 0, y: Number(input.y) || 0,
  };
  const surface = surfaces.get(owner) ?? open(owner);
  if (surface.pending >= 4) throw new Error("Theme preview busy");
  surface.pending++;
  clearTimeout(surface.timer);
  const { win } = surface;
  const job = surface.tail.then(async () => {
    if (win.isDestroyed()) throw new Error("Theme preview closed");
    win.setContentSize(request.width, request.height);
    const data = JSON.stringify(JSON.stringify(request));
    const result = await win.webContents.executeJavaScript(`(async () => {
      await window.themePreviewReady;
      const input = JSON.parse(${data});
      if (input.action === 'inspect' || input.action === 'hitTest') {
        await window.themePreview.request({ ...input, action: 'render' });
      }
      const result = await window.themePreview.request(input);
      await document.fonts.ready;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      return result;
    })()`);
    if (request.action !== "render" && request.action !== "interact") return result;
    const image = await win.webContents.capturePage();
    if (image.isEmpty()) throw new Error("Empty theme capture");
    return { ...result, image: image.toDataURL(), width: request.width, height: request.height };
  });
  surface.tail = job.catch(() => { if (surfaces.get(owner) === surface) releaseThemePreview(owner); });
  const watchdog = setTimeout(() => { if (surfaces.get(owner) === surface) releaseThemePreview(owner); }, 15000);
  try { return await job; }
  finally {
    clearTimeout(watchdog);
    if (--surface.pending === 0 && surfaces.get(owner) === surface) {
      surface.timer = setTimeout(() => releaseThemePreview(owner), 30000);
    }
  }
}
